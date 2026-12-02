import * as core from '@aura/core';
import type { AccessPrincipal, AppGrantBinding, GrantRecord, InstancePrincipal, InterfaceGrantState, RelayClaim, RelayGrant } from '@aura/core';
import { relayPath } from '@aura/core/relay-claim';
import { createHash } from 'node:crypto';
import { OWNER_AGENT_APPS, OWNER_UPSTREAM_APPS, SESSION_HOST_APPS, isInstanceIdOf } from '../../../server/session-hosts.mjs';
import type { AccessVia, DecideInput, InterfaceGrantRef } from './types.ts';

/**
 * D112 per-app interface grants, the kernel side of the shell: the ONE
 * resolver the access decision (decide.ts, the proxy-upstream exception),
 * the proxy's MCP filter (WP3) and the onward-call resolver (identify.ts,
 * relay notes) all ask, the in-flight table of relayed calls (P2), and the
 * rules for a delegated principal on the UI command channel (P3/P4).
 *
 * The verdict itself is core's (`interfaceGrantState`): this only gathers the
 * live facts (grant record, switch, installations, manifests) and never
 * decides differently. Every call re-reads them: there is no decision cache
 * (WP1), so a revoke, an expiry or the switch going off counts on the next
 * request and on the next onward call.
 *
 * Who can hold one (fails closed on anything else):
 *   - the consumer: an app instance by its OWN instance token (never a
 *     sidecar, a gateway or App Host call, a network address, a user, an API
 *     key), not itself an owner agent, acting for one user;
 *   - the provider: the trusted system copy of an OWNER_AGENT_APPS app that is
 *     not a session host (a Terminal's PTY and sessions are never grantable,
 *     Q3), or a protected provider (`protectedProvider`: a trusted system copy
 *     whose manifest offers an `http/mcp` interface with `delegation`; owner
 *     2026-12-02 §2), whose `provides[]` entry at exactly this path is
 *     `http/mcp` with `delegation` (absent: never grantable).
 */

// ── live facts ──────────────────────────────────────────────────────────────

/** One provided interface, as the manifest declares it or an instance registered it at runtime. */
export interface ProvidedLike { name: string; kind: string; address: string; access?: string; delegation?: { never?: readonly string[] } }

interface ManifestLike {
  provides?: ReadonlyArray<ProvidedLike>;
  consumes?: ReadonlyArray<{ name: string; kind: string; appId?: string } | '*'>;
}

/** The registry's read view (core `InterfaceCatalog.list`), structurally: the runtime registrations. */
export interface RuntimeInterfaceSource {
  list(filter?: { appId?: string }): ReadonlyArray<{ appId: string; name: string; kind: string; address: string; access?: string; source?: string }>;
}

/** What the provider rules read: the trusted-copy check, the manifest and the runtime registrations. A missing reader reads none. */
export type ProviderFacts = { isTrustedSystemCopy(appId: string): boolean; getManifest?(appId: string): ManifestLike | null | undefined; interfaces?: RuntimeInterfaceSource };

/** What the resolver reads. Structural, so tests can fake it; a missing part fails closed. */
export interface InterfaceGrantDeps {
  now(): number;
  /** The `interface-grants` security option (P5). A read error is off. */
  enabled(): Promise<boolean>;
  grants: { get(subject: { kind: 'app'; id: string }, permission: string, scope: core.GrantScope, opts: { includeExpired: true }): Promise<GrantRecord | null> } | null;
  mgr: {
    getManifest(appId: string): ManifestLike | null | undefined;
    isTrustedSystemCopy(appId: string): boolean;
    appGrantBinding(appId: string): Promise<AppGrantBinding>;
    installationIdOf(appId: string): Promise<string | null>;
    getInstance(instanceId: string): { appId: string; instanceId: string; inPool?: boolean; preview?: unknown; owner?: string } | undefined;
    /** The relay key of an instance's current start (the lifecycle's `relayKey`), for its notes. */
    relayKey?(instanceId: string): Buffer | null;
    /** D113: the registry's runtime registrations (an `access: grant` interface opened at runtime). Absent: none. */
    interfaces?: RuntimeInterfaceSource;
  } | null;
}

/** The running shell's facts. Read when asked, never created. */
export function liveInterfaceGrantDeps(): InterfaceGrantDeps {
  const svc = (): core.AuthServices | null => { try { return core.getAuthServices(); } catch { return null; } };
  const mgr = (): InterfaceGrantDeps['mgr'] => {
    try {
      const m = core.getAppManager();
      // Phase 8 (D97 §3.3): the relay key is the lifecycle module's (no new facade member).
      return {
        getManifest: (appId) => m.getManifest(appId),
        isTrustedSystemCopy: (appId) => m.isTrustedSystemCopy(appId),
        appGrantBinding: (appId) => m.appGrantBinding(appId),
        installationIdOf: (appId) => m.installationIdOf(appId),
        getInstance: (instanceId) => m.getInstance(instanceId),
        relayKey: (instanceId) => m.lifecycle.relayKey(instanceId),
        interfaces: m.interfaces,
      } as InterfaceGrantDeps['mgr'];
    } catch { return null; }
  };
  return {
    now: () => Date.now(),
    enabled: async () => {
      try {
        const store = svc()?.securityPolicy;
        if (!store) return false;
        // @security-control interface-grants
        return core.securityPolicyValue(await store.get(), core.INTERFACE_GRANTS_OPTION) === true;
      } catch {
        return false;
      }
    },
    get grants() { return svc()?.grants ?? null; },
    get mgr() { return mgr(); },
  };
}

// ── the resolver ────────────────────────────────────────────────────────────

/** Why no grant counts: core's states, plus `not-applicable` (not this kind of call) and `unavailable` (facts unreadable). */
export type InterfaceGrantRefusal = Exclude<InterfaceGrantState, 'active'> | 'not-applicable' | 'unavailable';

export type InterfaceGrantCheck = { ref: InterfaceGrantRef } | { ref: null; state: InterfaceGrantRefusal };

/** The `provides[]` entry at exactly `path` (no prefix, no query), if any. */
function providedAt(manifest: ManifestLike | null | undefined, path: string) {
  return manifest?.provides?.find((p) => p.address === path) ?? null;
}

/** Whether an app's manifest offers any interface for delegation (P2: then it is a deputy). */
export function declaresDelegation(manifest: ManifestLike | null | undefined): boolean {
  return !!manifest?.provides?.some((p) => p.kind === 'http/mcp' && p.delegation !== undefined);
}

/**
 * Every interface an app provides now: its manifest's `provides[]` and what
 * its instances registered at runtime (POST /api/interfaces, core registry).
 * Null when the registry can't be read: every caller then fails closed.
 */
export function providedEntries(appId: string, mgr: ProviderFacts): ProvidedLike[] | null {
  try {
    const declared = mgr.getManifest?.(appId)?.provides ?? [];
    const runtime = (mgr.interfaces?.list({ appId }) ?? [])
      .filter((v) => v.appId === appId && v.source === 'runtime')
      .map((v) => ({ name: v.name, kind: v.kind, address: v.address, ...(v.access ? { access: v.access } : {}) }));
    return [...declared, ...runtime];
  } catch {
    return null;
  }
}

/**
 * D113 Q2(b): whether an interface of `appId` is `access: grant` for the
 * gate: an `http/mcp` entry that says `access: grant` (any app, owner
 * 2026-12-02 "any app can set its interface protected"), or that offers
 * `delegation` on a trusted system copy (owner 2026-12-02 §2; on any other
 * app `delegation` stays ignored, as before).
 */
// @security-control inv.interface-access-grant
export function isGrantInterface(entry: ProvidedLike | null | undefined, appId: string, mgr: Pick<ProviderFacts, 'isTrustedSystemCopy'>): boolean {
  if (!entry || entry.kind !== 'http/mcp') return false;
  if (entry.access === 'grant') return true;
  return entry.delegation !== undefined && entry.access === undefined && mgr.isTrustedSystemCopy(appId) === true;
}

/** The stable key of one grant record: what WP3's session map and stream follower drop on a revoke or expiry. */
export const grantKey = (consumer: string, permission: string, userId: string): string => `${consumer}|${permission}|user:${userId}`;

/**
 * A provider whose interfaces a grant can name at all (before any record is
 * read). The approval side (lib/interfaceGrants.ts) asks the same; the entry
 * itself must still be `access: grant` (`isGrantInterface`).
 *   - the owner agents, the Console and the session hosts (owner 2026-12-02
 *     "SMG track 2", decision B: the Terminal's and the Console's MCP too):
 *     only their trusted system copy (a same-id copy in another scope never);
 *   - any other app: when it provides an `access: grant` interface.
 */
export function providerQualifies(providerAppId: string, mgr: ProviderFacts): boolean {
  if (OWNER_UPSTREAM_APPS.has(providerAppId) || SESSION_HOST_APPS.has(providerAppId)) return mgr.isTrustedSystemCopy(providerAppId) === true;
  return protectedProvider(providerAppId, mgr);
}

/**
 * A protected provider (owner 2026-12-02 §2, Q1; D113 Q2(b): derived from the
 * manifest and the runtime registrations, no app id named here): an app, not
 * a session host, that provides an `access: grant` interface
 * (`isGrantInterface`). Its upstream is not any app's by its own token
 * (decide.ts): only the owner, the user's own use of it, its own instance, an
 * interface grant for exactly a grant interface's address, or (an app that is
 * not a trusted deputy, `openInterfaceAt`) the exact address of one of its
 * `open` interfaces. A user-scope app declaring only `delegation`, or a user
 * copy shadowing a system app, is not one by that. Unreadable registrations:
 * protected (fail closed).
 */
export function protectedProvider(appId: string, mgr: ProviderFacts): boolean {
  if (SESSION_HOST_APPS.has(appId)) return false;
  const entries = providedEntries(appId, mgr);
  if (!entries) return true;
  return entries.some((e) => isGrantInterface(e, appId, mgr));
}

/**
 * D113 rule for aggregators (owner 2026-12-02 SMG): whether an app holds any
 * interface grant (`interface.use:*`, not expired, any user), so it may
 * forward granted tools; its runtime interfaces are then `access: grant`
 * (POST /api/interfaces). A store that can't be read counts as holding one
 * (fail closed: the registration becomes `grant`).
 */
// @security-control inv.interface-access-grant
export async function holdsInterfaceGrant(appId: string, grants: GrantLister | null = liveGrantLister()): Promise<boolean> {
  if (!grants) return true;
  try {
    const held = await grants.listFor({ kind: 'app', id: appId });
    return held.some((g) => core.parseInterfaceUsePermission(g.permission) !== null);
  } catch {
    return true;
  }
}
/** The grant store's read of one subject's grants (GrantStore `listFor`), structurally. */
type GrantLister = { listFor(s: { kind: 'app'; id: string }): Promise<ReadonlyArray<{ permission: string }>> };
function liveGrantLister(): GrantLister | null {
  try { return core.getAuthServices().grants; } catch { return null; }
}

/**
 * D113 Q13: whether `path` is exactly the address of one of `appId`'s
 * `access: grant` interfaces (query ignored). Every call the shell relays
 * there carries its signed claim, or isn't relayed at all. Unreadable: true
 * (fail closed).
 */
// @security-control inv.interface-relay-mandatory
export function grantInterfaceAt(appId: string, path: string, mgr: ProviderFacts): boolean {
  const entries = providedEntries(appId, mgr);
  if (!entries) return true;
  const pathOnly = path.split('?', 1)[0] ?? '';
  return entries.some((e) => isGrantInterface(e, appId, mgr) && (e.address === path || e.address === pathOnly));
}

/**
 * D113: whether `path` (what the provider's server receives, query included)
 * is exactly the address of one of `appId`'s `open` path-kind interfaces, on
 * an app whose upstream is protected only because it ALSO provides a grant
 * interface. Then any verified app reaches that one address as before. Never
 * for the owner agents, the Console, the session hosts or a trusted deputy
 * (a system copy offering `delegation`): their whole upstream stays
 * protected, unchanged. Exact match only (no prefix): an address with a query
 * is compared with the query, one without on the path alone.
 */
export function openInterfaceAt(appId: string, path: string, mgr: ProviderFacts): boolean {
  if (OWNER_UPSTREAM_APPS.has(appId) || SESSION_HOST_APPS.has(appId)) return false;
  try {
    if (mgr.isTrustedSystemCopy(appId) === true && declaresDelegation(mgr.getManifest?.(appId))) return false;
  } catch {
    return false;
  }
  const entries = providedEntries(appId, mgr);
  if (!entries) return false;
  const pathOnly = path.split('?', 1)[0] ?? '';
  return entries.some((e) => core.INTERFACE_PATH_KINDS.has(e.kind) && !isGrantInterface(e, appId, mgr) && e.delegation === undefined
    && (e.address.includes('?') ? path === e.address : pathOnly === e.address));
}

/**
 * THE resolver (WP2): the interface grant `principal` holds for the call
 * `path` on `providerAppId` (the path the provider's server receives, query
 * included: it must equal the interface's declared `address` exactly), or
 * why not. `via` is how the access resolver established the principal; only
 * `instance-token` can hold a grant.
 */
export async function interfaceGrantCheck(
  principal: AccessPrincipal, via: AccessVia | undefined, providerAppId: string, path: string,
  deps: InterfaceGrantDeps = liveInterfaceGrantDeps(),
): Promise<InterfaceGrantCheck> {
  const no = (state: InterfaceGrantRefusal): InterfaceGrantCheck => ({ ref: null, state });
  if (principal.kind !== 'instance') return no('not-applicable');
  if (via === 'relay-delegation') return chainGrantCheck(principal as InstancePrincipal, providerAppId, path, deps);
  if (via !== 'instance-token') return no('not-applicable');
  const p = principal as InstancePrincipal;
  if (p.sidecar || p.delegation || typeof p.userId !== 'string' || !p.userId) return no('not-applicable');
  const consumer = p.appId;
  if (consumer === providerAppId || OWNER_AGENT_APPS.has(consumer)) return no('not-applicable');
  try {
    const mgr = deps.mgr;
    if (!mgr || !deps.grants) return no('unavailable');
    if (!providerQualifies(providerAppId, mgr)) return no('not-applicable');
    const entries = providedEntries(providerAppId, mgr);
    if (!entries) return no('unavailable');
    const entry = entries.find((e) => e.address === path) ?? null;
    if (!entry) return no('not-applicable');
    if (!isGrantInterface(entry, providerAppId, mgr)) return no('not-delegable');
    // The consumer instance is running, as that app, and is a user's (not an unclaimed pool member), and is the
    // installed app (a Track P preview runs workspace code under the same id: never the installed app's grant).
    const inst = mgr.getInstance(p.instanceId);
    if (!inst || inst.appId !== consumer || inst.inPool || inst.preview) return no('none');
    const permission = core.interfaceUsePermission(providerAppId, entry.name);
    const record = await deps.grants.get({ kind: 'app', id: consumer }, permission, core.userScope(p.userId), { includeExpired: true });
    const facts = await interfaceGrantFacts(consumer, providerAppId, entry.name, deps);
    if (!facts) return no('unavailable');
    const never = facts.provider.never;
    const verdict = core.interfaceGrantState(record, facts);
    if (verdict.state !== 'active' || !record?.interface || !record.installationId) {
      return no(verdict.state === 'active' ? 'none' : verdict.state);
    }
    return {
      ref: {
        permission,
        provider: providerAppId,
        interface: entry.name,
        address: entry.address,
        providerInstallationId: record.interface.providerInstallationId,
        consumer,
        consumerInstanceId: p.instanceId,
        consumerInstallationId: record.installationId,
        userId: p.userId,
        tools: verdict.tools,
        never: [...never],
        expiresAt: typeof record.expiresAt === 'number' ? record.expiresAt : null,
        ...(record.approval ? { approval: record.approval } : {}),
        key: grantKey(consumer, permission, p.userId),
      },
    };
  } catch {
    return no('unavailable');
  }
}

/**
 * D113 F8 (confused deputy, a delegation chain): a forwarder F that serves a
 * call under a grant (identify.ts resolved its note to the ORIGINAL caller C,
 * `delegation` naming F) calls another app's grant interface for C. The call
 * gets the INTERSECTION, never more than either link:
 *   - C holds a live grant to F's `access: grant` interface, for the very
 *     tools/call it is serving (verified with the note: in flight, from F's
 *     instance, the operation's tools granted now; resolveRelayNote);
 *   - F itself holds a live grant to this interface (exactly this address),
 *     whose tools bound what passes (the proxy's MCP filter).
 * The ref is F's grant, with `onBehalfOf` naming C (the onward note's `o`,
 * the audit). A note that resolved to the owner (`relayedFor`) is no chain:
 * F then acts as itself. Limit (documented): a forwarder that uses its own
 * external credentials or files is trusted code; the kernel bounds only what
 * reaches it.
 */
// @security-control inv.interface-delegation-chain
async function chainGrantCheck(p: InstancePrincipal, target: string, path: string, deps: InterfaceGrantDeps): Promise<InterfaceGrantCheck> {
  const no = (state: InterfaceGrantRefusal): InterfaceGrantCheck => ({ ref: null, state });
  const d = p.delegation;
  if (!d || p.sidecar || typeof p.userId !== 'string' || !p.userId) return no('not-applicable');
  // Only a tools/call C is granted (resolveRelayNote checked the tools); never back into F, never C's own provider.
  if (!/^tools\/call:/.test(d.operation) || d.provider === target || p.appId === target) return no('not-applicable');
  const forwarder: InstancePrincipal = {
    kind: 'instance', appId: d.provider, instanceId: d.providerInstanceId, userId: p.userId, verification: 'verified',
    ...(p.systemId !== undefined ? { systemId: p.systemId } : {}),
  };
  const r = await interfaceGrantCheck(forwarder, 'instance-token', target, path, deps);
  if (!r.ref) return r;
  return { ref: { ...r.ref, onBehalfOf: { app: p.appId, instanceId: p.instanceId, permission: d.permission } } };
}

/** For a chain ref: C's grant to F's interface (`onBehalfOf.permission`) still counts now. True for a direct ref. */
async function onBehalfStillLive(ref: InterfaceGrantRef, deps: InterfaceGrantDeps): Promise<boolean> {
  const o = ref.onBehalfOf;
  if (!o) return true;
  const perm = core.parseInterfaceUsePermission(o.permission);
  const mgr = deps.mgr;
  if (!perm || perm.provider !== ref.consumer || !mgr) return false;
  const entry = providedEntries(perm.provider, mgr)?.find((e) => e.name === perm.name) ?? null;
  if (!entry) return false;
  const caller: InstancePrincipal = { kind: 'instance', appId: o.app, instanceId: o.instanceId, userId: ref.userId, verification: 'verified' };
  return (await interfaceGrantFor(caller, 'instance-token', perm.provider, entry.address, deps)) !== null;
}

/**
 * THE facts builder: the live facts core's `interfaceGrantState` judges a
 * grant of `consumer` on `providerAppId`'s interface `name` against (the
 * switch, both installations, the consumer's `consumes[]`, the provider's
 * delegation and never-delegable tools). The resolver above and the owner's
 * views (Settings, `aura get grants`) read the same, so a row can't say
 * active where the gate refuses. Null when the facts can't be read.
 */
export async function interfaceGrantFacts(
  consumer: string, providerAppId: string, name: string,
  deps: InterfaceGrantDeps = liveInterfaceGrantDeps(),
): Promise<core.InterfaceGrantFacts | null> {
  const mgr = deps.mgr;
  if (!mgr) return null;
  const entries = providedEntries(providerAppId, mgr);
  if (!entries) return null;
  const entry = entries.find((x) => x.name === name && x.kind === 'http/mcp') ?? null;
  const [enabled, binding, providerInstallation] = await Promise.all([
    deps.enabled(), mgr.appGrantBinding(consumer), mgr.installationIdOf(providerAppId),
  ]);
  return {
    now: deps.now(),
    enabled,
    consumer: binding,
    declared: core.consumesInterface(mgr.getManifest(consumer)?.consumes, providerAppId, name),
    provider: {
      installationId: providerInstallation,
      delegable: isGrantInterface(entry, providerAppId, mgr) && providerQualifies(providerAppId, mgr),
      never: [...(entry?.delegation?.never ?? [])],
    },
  };
}

/** The grant, or null (fail closed): `interfaceGrantCheck` without the reason. */
export async function interfaceGrantFor(
  principal: AccessPrincipal, via: AccessVia | undefined, providerAppId: string, path: string,
  deps: InterfaceGrantDeps = liveInterfaceGrantDeps(),
): Promise<InterfaceGrantRef | null> {
  return (await interfaceGrantCheck(principal, via, providerAppId, path, deps)).ref;
}

/** decide.ts `DecideDeps.interfaceGrant`: the proxy-upstream call `input` names (resourceFor fills `path`). */
export function interfaceGrantForInput(input: DecideInput, deps: InterfaceGrantDeps = liveInterfaceGrantDeps()): Promise<InterfaceGrantRef | null> {
  const { appId, path } = input.resource;
  if (input.action.rule?.target !== 'proxy-upstream' || !appId || typeof path !== 'string') return Promise.resolve(null);
  return interfaceGrantFor(input.principal, input.auth.via, appId, path, deps);
}

/**
 * The same grant again, now (WP3's stream follower, the session map): null
 * once it no longer counts (revoked, expired, suspended, bindings changed,
 * the consumer instance gone) or counts for another record (re-approved:
 * other tools or expiry, a new approval), so the follower ends what rode on it.
 */
export async function recheckInterfaceGrant(ref: InterfaceGrantRef, deps: InterfaceGrantDeps = liveInterfaceGrantDeps()): Promise<InterfaceGrantRef | null> {
  const principal: InstancePrincipal = {
    kind: 'instance', appId: ref.consumer, instanceId: ref.consumerInstanceId, userId: ref.userId, verification: 'verified',
  };
  const now = await interfaceGrantFor(principal, 'instance-token', ref.provider, ref.address, deps);
  if (!now) return null;
  // A chain (D113 F8): the original caller's grant to the forwarder must still count too.
  if (!(await onBehalfStillLive(ref, deps))) return null;
  const same = now.consumerInstallationId === ref.consumerInstallationId && now.providerInstallationId === ref.providerInstallationId
    && now.expiresAt === ref.expiresAt && (now.approval ?? null) === (ref.approval ?? null)
    && now.tools.length === ref.tools.length && now.tools.every((t, i) => t === ref.tools[i]);
  return same ? (ref.onBehalfOf ? { ...now, onBehalfOf: ref.onBehalfOf } : now) : null;
}

// ── relayed calls in flight (P2: no replay, no cross-provider reuse) ────────

/**
 * One call the shell relayed to a deputy (a provider that declares
 * `delegation`), while it runs: the provider may send its note back on its
 * onward OS calls only for as long as this entry lives, only from the
 * instance it was relayed to, and only for this caller, these installations
 * and this operation. In memory: a shell restart empties it, so every older
 * note fails closed (WP1 decision).
 *
 *   grant  a call let through by an interface grant (the note carries `g`);
 *          keyed by `g.n`
 *   owner  a call of an owner-level caller (the owner, the operator, a
 *          trusted owner agent, the shell itself); keyed by the note's digest
 */
interface InFlight {
  kind: 'grant' | 'owner';
  providerInstanceId: string;
  method: string;
  path: string;
  /** When the note dies even if nobody releases it (the relay's window). */
  until: number;
  grant?: RelayGrant;
  /** The user the consumer instance acts for (grant notes). */
  userId?: string;
}

const inFlight = new Map<string, InFlight>();
/**
 * Never more than this many at once: a flood of relayed calls fails closed rather than grows the table.
 * Two budgets, so granted consumers can never crowd out the owner's own calls to a deputy: owner-level
 * notes have MAX_IN_FLIGHT of their own; grant notes share MAX_GRANT_IN_FLIGHT, and one grant (one
 * consumer app for one user) holds at most MAX_IN_FLIGHT_PER_GRANT of them.
 */
export const MAX_IN_FLIGHT = 10_000;
export const MAX_GRANT_IN_FLIGHT = 2_000;
export const MAX_IN_FLIGHT_PER_GRANT = 32;
const counts = { owner: 0, grant: 0 };
const perGrant = new Map<string, number>();
const grantKeyOf = (e: InFlight): string | null => (e.kind === 'grant' && e.grant ? grantKey(e.grant.a, e.grant.p, e.userId ?? '') : null);

function add(k: string, e: InFlight): void {
  inFlight.set(k, e);
  counts[e.kind]++;
  const gk = grantKeyOf(e);
  if (gk) perGrant.set(gk, (perGrant.get(gk) ?? 0) + 1);
}

function remove(k: string): void {
  const e = inFlight.get(k);
  if (!e) return;
  inFlight.delete(k);
  counts[e.kind]--;
  const gk = grantKeyOf(e);
  if (gk) {
    const n = (perGrant.get(gk) ?? 1) - 1;
    if (n > 0) perGrant.set(gk, n); else perGrant.delete(gk);
  }
}
/** The longest a relayed call may keep its note: the relay's onward window (core RELAY_GRANT_TTL_S). */
const NOTE_WINDOW_MS = core.RELAY_GRANT_TTL_S * 1000;

const digest = (note: string): string => `o:${createHash('sha256').update(note).digest('base64url')}`;

function sweep(now: number): void {
  for (const [k, e] of inFlight) if (e.until <= now) remove(k);
}

/** The claim's payload, unverified (to find its kind); null if it isn't one. */
function claimPayload(note: string): (RelayClaim & Record<string, unknown>) | null {
  try {
    const parts = note.split('.');
    if (parts.length !== 3 || parts[0] !== 'agr1') return null;
    const c = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf-8')) as RelayClaim & Record<string, unknown>;
    return c && typeof c === 'object' && c.v === 1 ? c : null;
  } catch {
    return null;
  }
}

/**
 * Register a relayed call's note (relay.ts, when it signs one for a deputy).
 * False when the table is full: the caller then sends no note (fail closed).
 */
export function registerRelayNote(
  note: string, call: { instanceId: string; method: string; path: string }, extra: { grant?: RelayGrant; userId?: string } = {},
  now = Date.now(),
): boolean {
  sweep(now);
  if (extra.grant ? counts.grant >= MAX_GRANT_IN_FLIGHT : counts.owner >= MAX_IN_FLIGHT) return false;
  const entry: InFlight = {
    kind: extra.grant ? 'grant' : 'owner',
    providerInstanceId: call.instanceId,
    method: call.method.toUpperCase(),
    path: relayPath(call.path),
    until: now + NOTE_WINDOW_MS,
    ...(extra.grant ? { grant: { ...extra.grant } } : {}),
    ...(extra.userId ? { userId: extra.userId } : {}),
  };
  const gk = grantKeyOf(entry);
  if (gk && (perGrant.get(gk) ?? 0) >= MAX_IN_FLIGHT_PER_GRANT) return false;
  const k = extra.grant ? extra.grant.n : digest(note);
  remove(k);
  add(k, entry);
  return true;
}

/** The relayed call ended (its response or stream finished, or it was aborted): its note is dead. Idempotent. */
export function releaseRelayNote(note: string | null | undefined): void {
  if (!note) return;
  const c = claimPayload(note);
  const n = c?.g && typeof (c.g as RelayGrant).n === 'string' ? (c.g as RelayGrant).n : null;
  remove(n ?? digest(note));
}

/**
 * Drop every grant note of one grant (`ref.key`), or every grant note at all
 * (no key: the switch went off, P5). WP3's follower calls it on a revoke,
 * an expiry or `security:optionChanged`; the resolver re-checks the live
 * grant on every note anyway, so this only ends them sooner.
 */
export function dropGrantNotes(key?: string): void {
  for (const [k, e] of inFlight) {
    if (e.kind !== 'grant' || !e.grant) continue;
    if (key === undefined || grantKey(e.grant.a, e.grant.p, e.userId ?? '') === key) remove(k);
  }
}

/** How many notes are in flight (tests, diagnostics). */
export const relayNotesInFlight = (): number => inFlight.size;

// ── a note sent back by a deputy (identify.ts) ──────────────────────────────

/**
 * What a note a provider sent back on an onward call proves:
 *   owner      it serves an owner-level caller's call: the provider keeps its
 *              own identity, with the owner-agent level (decide.ts)
 *   delegated  it serves a consumer's call under an interface grant: the
 *              principal is the CONSUMER, carrying `delegation`
 * Null: invalid, foreign, expired, replayed, mismatched or no longer granted.
 * Never a fallback to the provider's own rights (P2, fail closed).
 */
export type RelayNoteResult =
  | { kind: 'owner' }
  | { kind: 'delegated'; principal: InstancePrincipal };

/** The operation a note may act for on onward calls: `tools/call:<tool>[#<tool>…]`, every tool granted now. */
function onwardToolsAllowed(op: string, tools: readonly string[]): boolean {
  const m = /^tools\/call:(.+)$/.exec(op);
  if (!m) return false;
  const named = m[1]!.split('#');
  return named.length > 0 && named.every((t) => core.INTERFACE_TOOL_RE.test(t) && tools.includes(t));
}

export async function resolveRelayNote(
  note: string, provider: InstancePrincipal, deps: InterfaceGrantDeps = liveInterfaceGrantDeps(),
): Promise<RelayNoteResult | null> {
  try {
    const mgr = deps.mgr;
    if (!mgr?.relayKey || provider.sidecar || provider.delegation) return null;
    const key = mgr.relayKey(provider.instanceId);
    if (!key) return null;
    const now = deps.now();
    sweep(now);
    const manifest = mgr.getManifest(provider.appId);
    // Only a deputy's notes mean anything, and only for one of its delegated interfaces.
    const inst = mgr.getInstance(provider.instanceId);
    if (!inst || inst.appId !== provider.appId || !providerQualifies(provider.appId, mgr)) return null;
    const relayedTo = (c: RelayClaim): boolean => {
      const entry = providedAt(manifest, c.p);
      return !!entry && entry.kind === 'http/mcp' && entry.delegation !== undefined;
    };
    // A grant note: the call was relayed to one of its `access: grant` interfaces (manifest or runtime, D113).
    const grantRelayedTo = (c: RelayClaim): boolean => {
      const entry = providedEntries(provider.appId, mgr)?.find((e) => e.address === c.p) ?? null;
      return isGrantInterface(entry, provider.appId, mgr);
    };

    const payload = claimPayload(note);
    if (!payload) return null;
    if (payload.g === undefined) {
      // Only a deputy (an app offering delegation) acts for an owner-level caller (P2, unchanged).
      if (!declaresDelegation(manifest)) return null;
      // An owner-level caller's call: genuine (this key), for this instance, while in flight.
      const entry = inFlight.get(digest(note));
      if (!entry || entry.kind !== 'owner' || entry.providerInstanceId !== provider.instanceId || entry.until <= now) return null;
      // Its own `exp` is the relay window (30 s); the in-flight entry, bounded by the onward window, is what keeps it alive.
      const claim = core.verifyRelayClaim(note, {
        key, instanceId: provider.instanceId, method: entry.method, path: entry.path, now: payload.iat * 1000,
      });
      if (!claim || claim.g !== undefined || !relayedTo(claim) || claim.iat * 1000 + NOTE_WINDOW_MS <= now) return null;
      return { kind: 'owner' };
    }

    const claim = core.verifyRelayNote(note, { key, instanceId: provider.instanceId, now });
    if (!claim) return null;
    const g = claim.g;
    const entry = inFlight.get(g.n);
    if (!entry || entry.kind !== 'grant' || !entry.grant || entry.providerInstanceId !== provider.instanceId || entry.until <= now) return null;
    const e = entry.grant;
    if (e.p !== g.p || e.a !== g.a || e.ci !== g.ci || e.ins !== g.ins || e.pins !== g.pins || e.op !== g.op || e.n !== g.n) return null;
    if (e.o !== g.o || e.oi !== g.oi) return null;
    if (claim.m !== entry.method || claim.p !== entry.path || !grantRelayedTo(claim)) return null;
    const perm = core.parseInterfaceUsePermission(g.p);
    if (!perm || perm.provider !== provider.appId || !entry.userId) return null;
    // The consumer as it is NOW: running, its grant live and bound to the same installations.
    const consumer: InstancePrincipal = {
      kind: 'instance', appId: g.a, instanceId: g.ci, userId: entry.userId, verification: 'verified',
      ...(provider.systemId !== undefined ? { systemId: provider.systemId } : {}),
    };
    const ref = await interfaceGrantFor(consumer, 'instance-token', provider.appId, claim.p, deps);
    if (!ref || ref.permission !== g.p || ref.consumerInstallationId !== g.ins || ref.providerInstallationId !== g.pins) return null;
    if (!onwardToolsAllowed(g.op, ref.tools)) return null;
    return {
      kind: 'delegated',
      principal: {
        ...consumer,
        delegation: { provider: provider.appId, providerInstanceId: provider.instanceId, permission: g.p, operation: g.op },
      },
    };
  } catch {
    return null;
  }
}

// ── a delegated principal (P3/P4) ───────────────────────────────────────────

/** What the protected set is read from: the app manager (a manifest list and the trusted-copy check). */
export type ProtectedAppsSource = Parameters<typeof protectedProvider>[1] & { getManifests(): ReadonlyArray<{ id: string }> };

/**
 * The apps a delegated principal never acts on (P3/P4): the owner agents (the
 * Terminal, aurashelld) and every protected provider (owner 2026-12-02 §2: the
 * same manifest-derived rule that guards its upstream, `protectedProvider`), so
 * a consumer acting through aurashelld controls no Webviewer window either.
 * Null when the app manager can't answer: every caller then fails closed.
 */
export function protectedApps(mgr: ProtectedAppsSource | null = liveProtectedAppsSource()): ReadonlySet<string> | null {
  if (!mgr) return null;
  try {
    return new Set([...OWNER_AGENT_APPS, ...mgr.getManifests().map((m) => m.id).filter((id) => protectedProvider(id, mgr))]);
  } catch {
    return null;
  }
}
function liveProtectedAppsSource(): ProtectedAppsSource | null {
  try { return core.getAppManager() as unknown as ProtectedAppsSource; } catch { return null; }
}

/** Whether an app, or the app an instance id names, is protected (every app is, when the set is unknown). */
export function isProtectedApp(appId: string | null | undefined, prot: ReadonlySet<string> | null = protectedApps()): boolean {
  return !!appId && (!prot || prot.has(appId));
}
export function isProtectedInstanceId(instanceId: string | null | undefined, prot: ReadonlySet<string> | null = protectedApps()): boolean {
  return !!instanceId && (!prot || [...prot].some((a) => isInstanceIdOf(instanceId, a)));
}

/** The principal acts for a consumer under an interface grant (identify.ts set it from a verified note). */
export const isDelegated = (p: AccessPrincipal | null | undefined): p is InstancePrincipal & { delegation: NonNullable<InstancePrincipal['delegation']> } =>
  !!p && p.kind === 'instance' && !!(p as InstancePrincipal).delegation;

/**
 * The UI commands a delegated principal may run (P3/P4): the window and
 * workspace operations aurashelld's tools use, read-only views, and locking
 * (never unlocking). Everything else is refused, in particular input and
 * keyboard (`sendKey`, `openKeyboard`, `closeKeyboard`, `setKeyboardPolicy`),
 * `toggleProcessManager` and every future action.
 */
export const DELEGABLE_UI_ACTIONS: ReadonlySet<string> = new Set([
  'launchApp', 'focusWindow', 'closeWindow', 'reloadWindow', 'renameWindow',
  'switchWorkspace', 'renameWorkspace', 'newWorkspace', 'switchLayout',
  'setZoom', 'fullscreen', 'getViewportInfo', 'setViewport',
  'lockScreen',
  'openLauncher', 'closeLauncher', 'searchLauncher',
  'openProcessManager', 'closeProcessManager',
  'clock', 'snapshot',
]);

/** Params that would name another command: a delegated principal gets no nested dispatch. */
const NESTED_KEYS = ['action', 'actions', 'command', 'commands', 'batch'];

/**
 * Whether a delegated principal may run this UI command, judged on its
 * effective target where the server knows it (`launchApp.appId`); a window
 * is judged by the desktop's own view table (index.astro `needView`, with the
 * server-set constraint). Null when allowed, else the refusal message.
 */
export function delegatedUiCommand(
  action: string, params: Record<string, unknown> | undefined, prot: ReadonlySet<string> | null = protectedApps(),
): string | null {
  if (!DELEGABLE_UI_ACTIONS.has(action)) return `"${action}" is not available to an app acting through an interface grant`;
  const p = params ?? {};
  if (NESTED_KEYS.some((k) => k in p)) return 'a command that names other commands is not available through an interface grant';
  if (action === 'launchApp' && (typeof p['appId'] !== 'string' || isProtectedApp(p['appId'], prot))) {
    return 'this app cannot be started through an interface grant';
  }
  if (action === 'lockScreen' && p['mode'] !== 'on') return 'only locking the screen is available through an interface grant';
  return null;
}

/** The constraint the broker puts on a delegated `ui:command` (server-set; a caller-sent one is dropped); null when the set is unknown (refuse). */
export interface UiConstraint { protectedApps: string[] }
export const uiConstraint = (prot: ReadonlySet<string> | null = protectedApps()): UiConstraint | null => (prot ? { protectedApps: [...prot] } : null);

// ── discovery and listing (P3/P4, owner amendment: visible, not controllable) ─

/** The snapshot parts a delegated principal sees; any other (and any future one) is left out. */
const SNAPSHOT_PARTS = new Set(['desktop', 'lockScreen', 'statusBar', 'viewport', 'launcher', 'processManager']);

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Whether a listed object is (about) a protected app's window or instance. */
function protectedEntry(o: Record<string, unknown>, prot: ReadonlySet<string> | null): boolean {
  return isProtectedApp(typeof o['appId'] === 'string' ? o['appId'] : null, prot)
    || isProtectedInstanceId(typeof o['instanceId'] === 'string' ? o['instanceId'] : null, prot)
    || isProtectedInstanceId(typeof o['parentInstanceId'] === 'string' ? o['parentInstanceId'] : null, prot);
}

/**
 * Owner amendment to P3/P4 (2026-11-29): discovery is not authorization.
 * Window names and titles stay visible to every caller, protected apps'
 * included; what a protected window refuses is control (focus, rename,
 * close, reload, input, its contents), enforced by the route rules, the
 * broker's constraint and the desktop's `needView`. A listed protected entry
 * (by app, instance or parent instance) is only marked `protected: true`, so
 * a caller can tell it will be refused. Generic: it walks the whole value.
 */
function markProtected(v: unknown, prot: ReadonlySet<string> | null): unknown {
  if (Array.isArray(v)) return v.map((x) => markProtected(x, prot));
  if (!isRecord(v)) return v;
  const out = Object.fromEntries(Object.entries(v).map(([k, x]) => [k, markProtected(x, prot)]));
  return protectedEntry(v, prot) ? { ...out, protected: true } : out;
}

/** A `snapshot` result for a delegated principal: only the known parts, every protected entry marked (nothing hidden). */
export function delegatedSnapshot(result: unknown, prot: ReadonlySet<string> | null = protectedApps()): unknown {
  if (!isRecord(result)) return result;
  return Object.fromEntries(Object.entries(result).filter(([k]) => SNAPSHOT_PARTS.has(k)).map(([k, x]) => [k, markProtected(x, prot)]));
}

/**
 * GET /api/apps for a delegated principal: names, titles and states as for
 * anyone, a protected app's instances and windows marked `protected: true`;
 * the shell's own wiring (upstream host and network, sidecar hosts) is left out for every
 * app (it is the WS proxy's and App Host router's, never a consumer's).
 */
export function delegatedAppsListing<T extends { manifest: { id: string }; instances: unknown[]; activities: unknown[] }>(
  apps: T[], protSet: ReadonlySet<string> | null = protectedApps(),
): T[] {
  return apps.map((a) => {
    const prot = isProtectedApp(a.manifest.id, protSet);
    const instances = a.instances.map((i) => {
      if (!isRecord(i)) return i;
      // The shell's own wiring, never a consumer's: upstream host and network (R2's network topology), sidecar hosts.
      const { upstreamHost: _u, upstreamNetwork: _n, sidecarHosts: _s, ...rest } = i;
      return prot ? { ...rest, protected: true } : rest;
    });
    const activities = prot ? a.activities.map((x) => (isRecord(x) ? { ...x, protected: true } : x)) : a.activities;
    return { ...a, instances, activities };
  });
}
