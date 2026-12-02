import type { AccessPrincipal, AppManager, InstancePrincipal, RelayGrant } from '@aura/core';
import { DEFAULT_OWNER_ID } from '@aura/core';
import { randomUUID } from 'node:crypto';
import { OWNER_AGENT_APPS, OWNER_UPSTREAM_APPS, isTrustedOwnerAgent } from './identify.ts';
import { declaresDelegation, protectedProvider, providerQualifies, registerRelayNote, releaseRelayNote } from './interfaceGrants.ts';
import type { InterfaceGrantRef } from './types.ts';
import { RELAY_SIGNER_KEY } from '../../../server/access-bridge.mjs';

/**
 * D89 B4: the shell's relay claim on a call it forwards to an owner-agent
 * app's server (the Terminal, aurashelld). The claim (core
 * app-hosts/relayClaim.ts, signed by AppManager with the instance's per-start
 * key) proves to that server that the shell relayed the call, and names the
 * caller the shell authorized. Never a credential: no token, cookie or key.
 *
 * One answer for every relay: /api/proxy, the WS proxy and App Hosts (through
 * the access bridge `relayClaim`), and the shell's own calls (terminal-embed.mjs).
 *
 * D112 (P2): to a deputy (an app whose `provides[]` offers `delegation`) the
 * claim is also the NOTE the deputy sends back on its onward OS calls
 * (identify.ts `resolveNoted`). Each one is registered in the in-flight table
 * (interfaceGrants.ts) while its call runs:
 *   - an owner-level caller's claim (`relayClaimFor`): the deputy then acts
 *     with the owner-agent level on that call's onward calls;
 *   - an interface-granted call's note (`relayGrantNoteFor`, carrying `g`):
 *     its onward calls are judged as the consumer.
 * Any other caller's claim is not registered, so a deputy can't act on it.
 */

export interface RelaySigner {
  relayClaim?(instanceId: string, call: { method: string; path: string; userId?: string; sid?: string; caller?: string; grant?: RelayGrant }): string | null;
  /** To tell a deputy (P2) and an owner-agent caller instance; absent: no note is registered (its onward calls fail closed). */
  getManifest?: AppManager['getManifest'];
  getInstance?: AppManager['getInstance'];
  isTrustedSystemCopy?: AppManager['isTrustedSystemCopy'];
}

/**
 * Whether the claim's caller acts at the owner level (P2: the only callers a
 * deputy may act for with its owner-agent level): the shell itself, the host
 * operator, the owner's account (always `default`, D47 rule 2) signed in or
 * through a trusted UI, or a trusted owner agent's instance (the System
 * Terminal; never a deputy itself, never a sidecar).
 */
function ownerLevelCaller(who: { userId?: string; caller: string }, mgr: RelaySigner): boolean {
  if (who.caller === 'system' || who.caller === 'operator') return true;
  if (who.caller === 'user' || who.caller.startsWith('owner-through:')) return who.userId === DEFAULT_OWNER_ID;
  const m = /^instance:(.+)$/.exec(who.caller);
  if (!m || !mgr.getInstance || !mgr.isTrustedSystemCopy) return false;
  const inst = mgr.getInstance(m[1]!);
  if (!inst) return false;
  const p: InstancePrincipal = {
    kind: 'instance', appId: inst.appId, instanceId: inst.instanceId, verification: 'verified',
    ...(who.userId ? { userId: who.userId } : {}),
  };
  return isTrustedOwnerAgent(p, mgr as Parameters<typeof isTrustedOwnerAgent>[1]);
}

/** A protected provider (interfaceGrants.ts `protectedProvider`), on the signer's manager; false when it can't tell. */
function protectedProviderOf(mgr: RelaySigner | null | undefined, appId: string): boolean {
  if (!mgr?.isTrustedSystemCopy) return false;
  try { return protectedProvider(appId, mgr as Parameters<typeof protectedProvider>[1]); } catch { return false; }
}

/** A provider a grant can name (interfaceGrants.ts `providerQualifies`), on the signer's manager; false when it can't tell. */
function grantNoteProvider(mgr: RelaySigner | null | undefined, appId: string): boolean {
  if (!mgr?.isTrustedSystemCopy) return false;
  try { return providerQualifies(appId, mgr as Parameters<typeof providerQualifies>[1]); } catch { return false; }
}

const isDeputy = (mgr: RelaySigner, appId: string): boolean => {
  try { return declaresDelegation(mgr.getManifest?.(appId) as Parameters<typeof declaresDelegation>[0]); } catch { return false; }
};

/** Who the shell authorized, in the claim's words. */
export function relayCaller(principal: AccessPrincipal | { kind: 'operator' } | null | undefined): { userId?: string; sid?: string; caller: string } {
  const p = principal as (AccessPrincipal & Record<string, unknown>) | null | undefined;
  switch (p?.kind) {
    case 'user': {
      const through = p['through'] as { appId?: string } | undefined;
      return {
        userId: p['userId'] as string,
        ...(typeof p['sessionId'] === 'string' && p['sessionId'] ? { sid: p['sessionId'] as string } : {}),
        caller: through?.appId ? `owner-through:${through.appId}` : 'user',
      };
    }
    case 'instance':
      return {
        ...(typeof p['userId'] === 'string' && p['userId'] ? { userId: p['userId'] as string } : {}),
        caller: `instance:${p['instanceId'] as string}`,
      };
    // The host operator acts for the owner (D29; D69: the claim names the user a session host serves).
    case 'operator': return { userId: DEFAULT_OWNER_ID, caller: 'operator' };
    case 'apiKey': return { caller: 'api-key' };
    default: return { caller: 'anonymous' };
  }
}

/**
 * The `x-aura-relay` value for one forwarded call, or null: only to an
 * OWNER_UPSTREAM_APPS instance (the owner agents, the Console) or a protected provider's (owner 2026-12-02 §2,
 * interfaceGrants.ts `protectedProvider`), and only when the instance's start has a key.
 * `path` is what the upstream receives (with its query). Never throws.
 */
export function relayClaimFor(
  mgr: RelaySigner | null | undefined,
  call: { appId: string | null | undefined; instanceId: string; method: string; path: string },
  who: { userId?: string; sid?: string; caller: string },
): string | null {
  if (!call.appId || !(OWNER_UPSTREAM_APPS.has(call.appId) || protectedProviderOf(mgr, call.appId))) return null;
  try {
    const claim = mgr?.relayClaim?.(call.instanceId, {
      method: call.method, path: call.path,
      ...(who.userId ? { userId: who.userId } : {}), ...(who.sid ? { sid: who.sid } : {}), caller: who.caller,
    }) ?? null;
    // P2: an owner-level call to a deputy: its note, while the call runs (else the table is full: no claim, fail closed).
    if (claim && mgr && isDeputy(mgr, call.appId) && ownerLevelCaller(who, mgr)
      && !registerRelayNote(claim, { instanceId: call.instanceId, method: call.method, path: call.path })) return null;
    return claim;
  } catch {
    return null;
  }
}

/** A relayed call's note, and how to end it once the call is over (its response or stream ended, or it was aborted). */
export interface RelayNote {
  header: string;
  /** The one-time call id (`g.n`), for the audit and the stream follower. */
  n: string;
  release(): void;
}

/**
 * D112: the relay claim of a call an interface grant let through
 * (`locals.access.grant`), carrying `g` (core `RelayGrant`): permission,
 * consumer app and instance, both installations, the operation and a
 * one-time id. `op` is the MCP operation of THIS call: `tools/call:<tool>`
 * (several in a batch: `tools/call:<a>#<b>`), or the method (`initialize`,
 * `tools/list`, `ping`, …); only a `tools/call` op lets the provider act on
 * onward calls, for exactly those tools while they stay granted. Null when
 * the provider can't be given one (not running, no key, the table full,
 * a malformed op): the caller then refuses the call.
 */
export function relayGrantNoteFor(
  mgr: RelaySigner | null | undefined,
  call: { appId: string | null | undefined; instanceId: string; method: string; path: string },
  grant: InterfaceGrantRef,
  op: string,
): RelayNote | null {
  if (!call.appId || call.appId !== grant.provider) return null;
  // D113 Q13: every provider a grant can name (interfaceGrants.ts `providerQualifies`: the owner agents, the Console,
  // the session hosts by their trusted copy, any app providing an `access: grant` interface) gets the note: the
  // relay claim is mandatory for a granted call, and names the consumer and the grant.
  if (!grantNoteProvider(mgr, call.appId)) return null;
  if (!/^[A-Za-z0-9._:/#-]{1,256}$/.test(op)) return null;
  try {
    const g: RelayGrant = {
      p: grant.permission, a: grant.consumer, ci: grant.consumerInstanceId,
      ins: grant.consumerInstallationId, pins: grant.providerInstallationId, op, n: randomUUID(),
      // D113 F8: a chain names the original caller the forwarder acts for.
      ...(grant.onBehalfOf ? { o: grant.onBehalfOf.app, oi: grant.onBehalfOf.instanceId } : {}),
    };
    const header = mgr?.relayClaim?.(call.instanceId, {
      method: call.method, path: call.path, userId: grant.userId, caller: `instance:${grant.consumerInstanceId}`, grant: g,
    }) ?? null;
    if (!header) return null;
    if (!registerRelayNote(header, { instanceId: call.instanceId, method: call.method, path: call.path }, { grant: g, userId: grant.userId })) return null;
    return { header, n: g.n, release: () => releaseRelayNote(header) };
  } catch {
    return null;
  }
}

/** The relayed call of an owner-level claim ended (the proxy route, the App Host and WS relays: when the response, stream or socket ends). Idempotent. */
export { releaseRelayNote };

/** How the shell's plain `.mjs` servers (WS proxy, App Hosts, terminal-embed) reach `relayClaimFor`: the one key, owned by server/access-bridge.mjs (`relayClaimOf`). */
export { RELAY_SIGNER_KEY };

export interface RelayRequest {
  appId: string | null | undefined;
  instanceId: string;
  method: string;
  path: string;
  /** The verified caller (the access resolver's principal). */
  principal?: AccessPrincipal | null;
  /** Or an App Host session the router verified: the user it signs in. */
  session?: { userId?: string; sid?: string } | null;
  /** Or the shell itself (a call it makes on its own behalf). */
  system?: boolean;
}

/**
 * Register the signer for the `.mjs` servers, over the live AppManager. In
 * every access mode (unlike the access bridge, which `off` leaves out): the
 * claim is not part of the report. Idempotent; a rebuilt shell replaces it.
 */
export function installRelaySigner(mgr: () => RelaySigner | null): void {
  const sign = (req: RelayRequest): string | null => {
    let who: { userId?: string; sid?: string; caller: string };
    if (req.system) who = { caller: 'system' };
    else if (req.session?.userId) who = { userId: req.session.userId, ...(req.session.sid ? { sid: req.session.sid } : {}), caller: 'user' };
    else who = relayCaller(req.principal);
    let m: RelaySigner | null = null;
    try { m = mgr(); } catch { m = null; }
    return relayClaimFor(m, req, who);
  };
  // P2: the App Host and WS relays end the note with their response or socket (access-bridge.mjs `releaseRelayOf`).
  (globalThis as Record<symbol, unknown>)[RELAY_SIGNER_KEY] = Object.assign(sign, { release: (note: string) => releaseRelayNote(note) });
}
