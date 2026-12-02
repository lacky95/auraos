/**
 * Per-app interface grants (D112): asked for through the shell, approved in
 * the owner's dialog with a tool subset and an expiry, kept in the grant
 * store. Modelled on lib/credentials.ts.
 *
 *   POST /api/interfaces/grants/requests        the consumer app (`osClient.interfaces.request`)
 *        {appId, name, tools?, purpose?, for?}  or the CLI in the System Terminal (`aura grant iface`,
 *                                               naming `for: <consumer>`) asks: a pending `fresh`
 *                                               `interface.grant` approval (202). The owner ticks
 *                                               the tools and picks the expiry in the shell's
 *                                               own dialog; its approve request writes the grant
 *                                               (lib/approvals/routes.ts `applyInterfaceGrant`)
 *   POST /api/interfaces/grants/requests/<id>   the requester collects `{ok, tools, expiresAt}`; never a token
 *   GET  /api/interfaces/grants?appId=&name=    the consumer's own grant: `{state, tools, expiresAt, reason?}`
 *
 * The grant is `interface.use:<provider>/<name>` for the consumer app, in one
 * user's scope, bound to the consumer installation (S1), the provider
 * installation, the interface and the approved tools (core
 * `auth/interfaceGrants.ts`). Whether it counts is always core's
 * `interfaceGrantState` over live facts (`grantFacts`); nothing here caches
 * a decision. The dialog is a convenience: the subset and the expiry are
 * validated here against the approval record (core `validateChoice`), and
 * expanding or extending a grant is a new request and a new approval.
 *
 * `startInterfaceGrantSweeper` announces expiries (event + audit) every 30 s
 * and at boot, and drops the grants of a provider that is no longer
 * installed (§2.9).
 */
import * as core from '@aura/core';
import type {
  AccessPrincipal, ApprovalRecord, GrantRecord, GrantScope, GrantSubject, InstancePrincipal, InterfaceGrantAsk,
  InterfaceGrantFacts,
} from '@aura/core';
import { OWNER_UPSTREAM_APPS, SESSION_HOST_APPS, isTrustedOwnerAgent, type ResolvedPrincipal } from './access/identify.ts';
import { isGrantInterface, providedEntries, providerQualifies, type ProviderFacts } from './access/interfaceGrants.ts';
import { countContractSignal } from './access/contractSignals.ts';
import { interfaceGrantDisplay, expiryText, requesterReason, DEFAULT_GRANT_EXPIRY, type ProviderTool } from './approvals/display.ts';
import {
  consumeApproval, json, liveApprovalDeps, refusal, requestApproval, requesterSummary, requesterView, type ApprovalServiceDeps,
} from './approvals/service.ts';

export const MAX_BODY_BYTES = 16 * 1024;
/** How often the sweeper announces expired grants (§2.9). */
export const SWEEP_INTERVAL_MS = 30_000;

/** The parts of a manifest this reads. */
export interface GrantManifest {
  consumes?: ReadonlyArray<{ name: string; kind: string; appId?: string } | '*'>;
  provides?: ReadonlyArray<{ name: string; kind: string; address?: string; description?: string; access?: string; delegation?: { never?: readonly string[] } }>;
}

export interface InterfaceGrantDeps extends ApprovalServiceDeps {
  resolve(request: Request): Promise<ResolvedPrincipal>;
  grants: {
    get(subject: GrantSubject, permission: string, scope: GrantScope, opts?: core.GrantListOptions): Promise<GrantRecord | null>;
    grant(subject: GrantSubject, permission: string, opts: Parameters<core.GrantStore['grant']>[2]): Promise<unknown>;
    /** The owner's revoke and the app's own release (`releaseInterfaceGrant`): the removed record, or null. */
    revoke(subject: GrantSubject, permission: string, scope: GrantScope): Promise<GrantRecord | null>;
  };
  /** The install scope and installation an app grant of `appId` counts for now (S1). */
  appBinding(appId: string): Promise<core.AppGrantBinding>;
  /** The current manifest of an installed app, or null. */
  manifest(appId: string): GrantManifest | null;
  /**
   * Whether `appId` is a provider whose delegable interfaces may be granted in
   * v1 (D112 B): the kernel resolver's own `providerQualifies` (the active
   * trusted system copy of an owner-agent app that is not a session host).
   */
  grantableProvider(appId: string): boolean;
  /** Whether `appId` is its active trusted system copy (`delegation` counts only there). Absent: `grantableProvider` answers. */
  trustedCopy?(appId: string): boolean;
  /** A trusted owner agent (the System Terminal's CLI): it may ask for another app (`for`). */
  isOwnerAgent(p: InstancePrincipal): boolean;
  /** The `interface-grants` security option (P5). A read error is off (fail closed). */
  enabled(): Promise<boolean>;
  /**
   * The provider's live `tools/list` for one interface, or null when it can't
   * be read (lib/access/mcpDelegation.ts `listProviderTools`); null fails the
   * request and the approval closed.
   */
  providerTools(provider: string, name: string): Promise<ProviderTool[] | null>;
  /** The `interface-undeclared` contract signal (report only). */
  countUndeclared(appId: string): void;
  now(): number;
}

export function liveInterfaceGrantDeps(): InterfaceGrantDeps {
  const svc = core.getAuthServices();
  const mgr = () => core.getAppManager();
  // D113: the provides are the manifest's and the runtime registrations (an `access: grant` interface opened at runtime).
  const manifest = (appId: string): GrantManifest | null => {
    try {
      const m = mgr();
      const declared = (m.getManifest(appId) as GrantManifest | undefined) ?? null;
      const provides = providedEntries(appId, m as unknown as ProviderFacts);
      if (!declared && !provides?.length) return null;
      return { ...(declared ?? {}), provides: provides ?? [] };
    } catch { return null; }
  };
  return {
    ...liveApprovalDeps(),
    resolve: async (request) => (await import('./auth.ts')).resolveCaller(request),
    grants: svc.grants,
    appBinding: async (appId) => {
      try { return await mgr().appGrantBinding(appId); } catch { return { scope: undefined, installationId: null }; }
    },
    manifest,
    grantableProvider: (appId) => {
      try { return providerQualifies(appId, mgr() as unknown as ProviderFacts); } catch { return false; }
    },
    trustedCopy: (appId) => {
      try { return mgr().isTrustedSystemCopy(appId) === true; } catch { return false; }
    },
    isOwnerAgent: (p) => {
      try { return isTrustedOwnerAgent(p, mgr()); } catch { return false; }
    },
    enabled: async () => {
      try { return core.securityPolicyValue(await svc.securityPolicy.get(), core.INTERFACE_GRANTS_OPTION) === true; } catch { return false; }
    },
    // WP3's `listProviderTools` on the interface's declared address. Any failure
    // (not installed, not running, unreadable answer) is null: no request (fail closed).
    providerTools: async (provider, name) => {
      const address = providedEntry({ manifest }, provider, name)?.address;
      if (typeof address !== 'string' || !address.startsWith('/')) return null;
      const { listProviderTools } = await import('./access/mcpDelegation.ts');
      return listProviderTools(provider, address).catch(() => null);
    },
    countUndeclared: (appId) => countContractSignal('interface-undeclared', appId),
    now: () => Date.now(),
  };
}

async function audit(deps: Pick<ApprovalServiceDeps, 'audit'>, entry: core.AuditInput): Promise<void> {
  try { await deps.audit(entry); } catch { /* the audit trail must not fail the request */ }
}

async function readBody(request: Request): Promise<Record<string, unknown> | Response> {
  if (Number(request.headers.get('content-length') ?? 0) > MAX_BODY_BYTES) return json({ error: 'body-too-large' }, 413);
  const text = await request.text().catch(() => null);
  if (text === null) return json({ error: 'invalid-request' }, 400);
  if (text.length === 0) return {};
  if (!/^application\/json\s*(;|$)/i.test(request.headers.get('content-type') ?? '')) return json({ error: 'json-required' }, 415);
  if (text.length > MAX_BODY_BYTES) return json({ error: 'body-too-large' }, 413);
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch { /* below */ }
  return json({ error: 'invalid-request' }, 400);
}

const APP_ID_RE = /^[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)+$/;
const IFACE_RE = /^[a-z][a-z0-9-]{0,127}$/;
const appSubject = (appId: string): GrantSubject => ({ kind: 'app', id: appId });

// ── who asks ────────────────────────────────────────────────────────────────

/**
 * The consumer and user a request is for. The consumer app asks for itself,
 * from its own instance (its server's token, or its page through the App Host
 * gateway), never a sidecar: sidecars don't inherit grants. A trusted owner
 * agent (the System Terminal's CLI, its own token) names the consumer with
 * `for`, for the owner. Everyone else is refused.
 */
async function asker(
  r: ResolvedPrincipal, forApp: unknown, deps: Pick<InterfaceGrantDeps, 'isOwnerAgent'>,
): Promise<{ principal: AccessPrincipal; consumer: string; userId: string } | Response> {
  if (r.rejected) return json({ error: 'invalid-credential' }, 401);
  const p = r.principal as AccessPrincipal;
  if (p.kind !== 'instance') {
    return json({ error: 'app-required', message: 'An app, or the CLI in the System Terminal, asks for an interface grant.' }, p.kind === 'anonymous' ? 401 : 403);
  }
  const inst = p as InstancePrincipal;
  if (inst.sidecar) return json({ error: 'sidecar-refused', message: 'A sidecar never asks for or holds an interface grant.' }, 403);
  if (r.via !== 'instance-token' && r.via !== 'gateway') return json({ error: 'app-required' }, 403);
  if (forApp === undefined || forApp === inst.appId) {
    if (!inst.userId) return json({ error: 'no-user', message: 'This instance acts for no user: a grant is for one user.' }, 403);
    return { principal: p, consumer: inst.appId, userId: inst.userId };
  }
  if (typeof forApp !== 'string' || !APP_ID_RE.test(forApp)) return json({ error: 'invalid-for', message: 'for is an app id' }, 400);
  // Only the owner's own agent names another app, and only for the owner (D29, C4).
  if (r.via !== 'instance-token' || !deps.isOwnerAgent(inst)) {
    return json({ error: 'not-your-app', message: 'An app asks only for itself.' }, 403);
  }
  return { principal: p, consumer: forApp, userId: inst.userId ?? core.ownerUserId() };
}

// ── facts ───────────────────────────────────────────────────────────────────

/** The provider's `provides[]` entry for the interface, if it is an MCP one. */
function providedEntry(deps: Pick<InterfaceGrantDeps, 'manifest'>, provider: string, name: string) {
  return deps.manifest(provider)?.provides?.find((p) => p.name === name && p.kind === 'http/mcp') ?? null;
}

/**
 * The live facts core's `interfaceGrantState` judges a grant against: the
 * switch, the consumer's binding and declaration, and the provider's
 * installation, delegation and never-delegable tools. The same primitives
 * the kernel's resolver reads (registry manifest, `appGrantBinding`, the
 * trusted system copy, the security option), read fresh on every call.
 */
export async function grantFacts(
  deps: Pick<InterfaceGrantDeps, 'enabled' | 'appBinding' | 'manifest' | 'grantableProvider' | 'now' | 'trustedCopy'>,
  consumer: string, provider: string, name: string,
): Promise<InterfaceGrantFacts> {
  const entry = providedEntry(deps, provider, name);
  const grantable = deps.grantableProvider(provider);
  const [enabled, consumerBinding, providerBinding] = await Promise.all([
    deps.enabled(), deps.appBinding(consumer), grantable ? deps.appBinding(provider) : Promise.resolve(null),
  ]);
  return {
    now: deps.now(),
    enabled,
    consumer: consumerBinding,
    declared: core.consumesInterface(deps.manifest(consumer)?.consumes, provider, name),
    provider: {
      installationId: providerBinding?.installationId ?? null,
      // The kernel resolver's own rule (D113 `isGrantInterface`): `access: grant`, or `delegation` on a trusted system copy.
      delegable: grantable && isGrantInterface(entry ? { address: '', ...entry } : null, provider, {
        isTrustedSystemCopy: (id) => (deps.trustedCopy ? deps.trustedCopy(id) : deps.grantableProvider(id)),
      }),
      never: entry?.delegation?.never ?? [],
    },
  };
}

/** The tools a grant may offer now: the provider's live list minus its never-delegable ones. */
async function offeredTools(deps: InterfaceGrantDeps, provider: string, name: string, never: readonly string[]): Promise<ProviderTool[] | null> {
  const listed = await deps.providerTools(provider, name).catch(() => null);
  if (!listed) return null;
  const no = new Set(never);
  const seen = new Set<string>();
  return listed.filter((t) => {
    if (!t || typeof t.name !== 'string' || !core.INTERFACE_TOOL_RE.test(t.name) || no.has(t.name) || seen.has(t.name)) return false;
    seen.add(t.name);
    return true;
  });
}

// ── asking ──────────────────────────────────────────────────────────────────

/** POST /api/interfaces/grants/requests `{appId, name, tools?, purpose?, for?}`. */
export async function requestInterfaceGrant(request: Request, deps: InterfaceGrantDeps): Promise<Response> {
  const r = await deps.resolve(request);
  if (r.rejected) return json({ error: 'invalid-credential' }, 401);
  const body = await readBody(request);
  if (body instanceof Response) return body;
  const who = await asker(r, body['for'], deps);
  if (who instanceof Response) return who;
  const { principal, consumer, userId } = who;
  const provider = body['appId'];
  const name = body['name'];
  if (typeof provider !== 'string' || !APP_ID_RE.test(provider) || typeof name !== 'string' || !IFACE_RE.test(name)) {
    return json({ error: 'invalid-interface', message: 'appId is the provider app id, name its interface name' }, 400);
  }
  if (provider === consumer) return json({ error: 'own-interface', message: 'An app needs no grant for its own interface.' }, 400);
  const consumerName = deps.appName(consumer);
  if (consumerName === null) return json({ error: 'unknown-app', message: `No app ${consumer} is installed.` }, 404);

  const facts = await grantFacts(deps, consumer, provider, name);
  if (!facts.enabled) {
    return json({ error: 'interface-grants-disabled', message: 'Interface grants are switched off in the security options.' }, 403);
  }
  if (!facts.declared) {
    deps.countUndeclared(consumer);
    return json({ error: 'interface-undeclared', message: `${consumer} does not declare ${provider}/${name} (http/mcp) in its consumes[].` }, 403);
  }
  if (!facts.provider.delegable) {
    return json({ error: 'not-delegable', message: `${provider}/${name} is not an interface AuraOS lets the owner grant to other apps.` }, 403);
  }
  if (!facts.consumer.installationId || !facts.provider.installationId) {
    return json({ error: 'no-installation', message: 'A grant is given to one installation of each app, and one of them has no installation record.' }, 409);
  }

  const offered = await offeredTools(deps, provider, name, facts.provider.never);
  if (!offered) return json({ error: 'provider-tools-unavailable', message: `AuraOS could not read the tools of ${provider}/${name}. Try again.` }, 503);
  if (offered.length === 0) return json({ error: 'no-delegable-tools', message: `${provider}/${name} offers no tool that may be granted.` }, 409);
  let tools: string[];
  if (body['tools'] === undefined) tools = offered.map((t) => t.name);
  else {
    const raw = body['tools'];
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > core.MAX_INTERFACE_GRANT_TOOLS || !raw.every((t) => typeof t === 'string')) {
      return json({ error: 'invalid-tools', message: 'tools is a non-empty list of tool names' }, 400);
    }
    const names = new Set(offered.map((t) => t.name));
    const unknown = (raw as string[]).find((t) => !names.has(t));
    if (unknown !== undefined) {
      const never = facts.provider.never.includes(unknown);
      return json({
        error: never ? 'tool-not-delegable' : 'unknown-tool', tool: unknown,
        message: never ? `${unknown} is never delegable.` : `${provider}/${name} offers no tool ${unknown}.`,
      }, 400);
    }
    tools = raw as string[];
  }
  const ask = core.interfaceGrantAsk({
    consumer, consumerInstallationId: facts.consumer.installationId, provider, providerInstallationId: facts.provider.installationId,
    interface: name, tools: [...new Set(tools)].sort(), userId,
  });
  if (!ask) return json({ error: 'invalid-request' }, 400);

  // A grant it holds now: the dialog says what this one replaces (renewal, expansion).
  const current = await deps.grants.get(appSubject(consumer), core.askPermission(ask), core.userScope(userId)).catch(() => null);
  const reason = requesterReason(body['purpose']);
  const entry = providedEntry(deps, provider, name);
  const created = await requestApproval(deps, principal, {
    action: 'interface.grant', payload: ask, level: 'fresh', keepPayload: true,
    display: (by) => interfaceGrantDisplay(ask, {
      consumer: consumerName, provider: deps.appName(provider) ?? provider,
      ...(entry?.description ? { description: entry.description } : {}),
    }, offered, by, {
      // The fixed owner-agent warning for the owner agents, the Terminal and the Console (decision B); an ordinary
      // app's `access: grant` interface acts as that app, not as you.
      ownerAgent: OWNER_UPSTREAM_APPS.has(provider) || SESSION_HOST_APPS.has(provider),
      replaces: current?.tools ? { tools: current.tools, expiresAt: current.expiresAt } : null,
      ...(reason ? { reason } : {}),
    }),
  });
  if (!created.ok) return refusal(created.reason);
  return json({
    ...requesterView(created.record), ok: false, needsApproval: true, approvalId: created.record.id,
    ...(created.resumed ? { resumed: true } : {}),
  }, 202);
}

/** The ask an `interface.grant` record binds, or null when it holds none (or another). */
export function recordAsk(record: Pick<ApprovalRecord, 'action' | 'payload' | 'payloadHash'>): InterfaceGrantAsk | null {
  if (record.action !== 'interface.grant') return null;
  const ask = core.interfaceGrantAsk(record.payload);
  return ask && core.payloadHash(ask) === record.payloadHash ? ask : null;
}

/** POST /api/interfaces/grants/requests/<id> `{appId, name, for?}`: `{ok, tools, expiresAt}` once approved. */
export async function collectInterfaceGrant(request: Request, id: string | undefined, deps: InterfaceGrantDeps): Promise<Response> {
  if (!id || !core.isApprovalId(id)) return refusal('not-found');
  const r = await deps.resolve(request);
  if (r.rejected) return json({ error: 'invalid-credential' }, 401);
  const body = await readBody(request);
  if (body instanceof Response) return body;
  const who = await asker(r, body['for'], deps);
  if (who instanceof Response) return who;
  const requester = core.approvalRequester(who.principal);
  const record = await deps.store.get(id);
  // Someone else's id, or another request, reads as unknown.
  if (!requester || !record || !core.sameRequester(requester, record.requester)) return refusal('not-found');
  const ask = recordAsk(record);
  if (!ask || ask.consumer !== who.consumer || ask.provider !== body['appId'] || ask.interface !== body['name']) {
    return json({ error: 'invalid-payload' }, 400);
  }
  const used = await consumeApproval(deps, who.principal, id, 'interface.grant', ask);
  if (!used.ok) return refusal(used.reason);
  const g = await deps.grants.get(appSubject(ask.consumer), core.askPermission(ask), core.userScope(ask.userId)).catch(() => null);
  if (!g || g.approval !== id || !g.tools) return json({ error: 'unavailable', message: 'The grant is no longer there (revoked, replaced or expired).' }, 409);
  return json({ ok: true, tools: g.tools, expiresAt: g.expiresAt ?? null });
}

// ── status ──────────────────────────────────────────────────────────────────

/** GET /api/interfaces/grants?appId=&name=[&for=]: the caller's own grant, as core judges it now. */
export async function interfaceGrantStatus(request: Request, deps: InterfaceGrantDeps): Promise<Response> {
  const r = await deps.resolve(request);
  if (r.rejected) return json({ error: 'invalid-credential' }, 401);
  const q = new URL(request.url).searchParams;
  const who = await asker(r, q.get('for') ?? undefined, deps);
  if (who instanceof Response) return who;
  const provider = q.get('appId') ?? '';
  const name = q.get('name') ?? '';
  if (!APP_ID_RE.test(provider) || !IFACE_RE.test(name)) return json({ error: 'invalid-interface' }, 400);
  const record = await deps.grants.get(appSubject(who.consumer), core.interfaceUsePermission(provider, name), core.userScope(who.userId), { includeExpired: true })
    .catch(() => null);
  // The kernel's own state (none, active, expired, suspended, consumer-changed, …), as the SDK documents it.
  const verdict = core.interfaceGrantState(record, await grantFacts(deps, who.consumer, provider, name));
  return json({
    state: verdict.state,
    tools: verdict.tools,
    expiresAt: record && verdict.state !== 'none' ? record.expiresAt ?? null : null,
  });
}

// ── releasing its own grant (owner 2026-12-02 "SMG track 2 decisions" 2) ───

/**
 * DELETE /api/interfaces/grants?appId=&name=: the calling app gives up ITS
 * OWN interface grant for one provider interface (`osClient.interfaces.release`).
 *   - own only: the subject is the verified calling app (its own instance
 *     token or its page through the App Host gateway, never a sidecar) and
 *     the user that instance acts for; there is no subject parameter, and
 *     `for` is refused (no release on another app's behalf);
 *   - bound to the calling installation: a record of another installation of
 *     the same app id is left alone (answered as nothing to release);
 *   - idempotent: nothing to release is `{ok: true, released: false}`, the
 *     same answer whatever another app holds (no information leak);
 *   - the same revoke as the owner's (GrantStore `revoke` → `permissions:changed`):
 *     open MCP sessions, streams and in-flight relay notes bound to the grant
 *     end at once (mcpDelegation.ts `followGrantChanges`, the grant follower);
 *   - audited `interface.grant-released` (actor: the app; on behalf of no one);
 *   - it only ever removes: no escalation, no transfer, no new grant.
 */
// @security-control inv.interface-grant-release
export async function releaseInterfaceGrant(request: Request, deps: InterfaceGrantDeps): Promise<Response> {
  const r = await deps.resolve(request);
  if (r.rejected) return json({ error: 'invalid-credential' }, 401);
  const q = new URL(request.url).searchParams;
  if (q.has('for')) return json({ error: 'not-your-app', message: 'An app releases only its own interface grants.' }, 403);
  const who = await asker(r, undefined, deps);
  if (who instanceof Response) return who;
  const { consumer, userId } = who;
  const provider = q.get('appId') ?? '';
  const name = q.get('name') ?? '';
  if (!APP_ID_RE.test(provider) || !IFACE_RE.test(name)) return json({ error: 'invalid-interface', message: 'appId is the provider app id, name its interface name' }, 400);
  const permission = core.interfaceUsePermission(provider, name);
  const scope = core.userScope(userId);
  const subject = appSubject(consumer);
  const [record, binding] = await Promise.all([
    deps.grants.get(subject, permission, scope, { includeExpired: true }).catch(() => null),
    deps.appBinding(consumer),
  ]);
  // Only this installation's grant (S1): an older installation's record is not the caller's to act on.
  if (!record || !binding.installationId || record.installationId !== binding.installationId) return json({ ok: true, released: false });
  const removed = await deps.grants.revoke(subject, permission, scope);
  if (!removed) return json({ ok: true, released: false });
  const inst = who.principal as InstancePrincipal;
  await audit(deps, {
    by: { kind: 'system' }, action: 'interface.grant-released', target: core.grantAuditTarget(consumer, permission), outcome: 'ok',
    detail: {
      actor: `app:${consumer}`, actorInstance: inst.instanceId, onBehalfOf: null, consumer, consumerInstallation: binding.installationId,
      provider, interface: name, tools: removed.tools ?? [], user: userId, ...(removed.approval ? { approval: removed.approval } : {}),
    },
  });
  return json({ ok: true, released: true });
}

// ── applying the owner's choice (the approve request) ───────────────────────

/** Why an approve with choices is refused, as the dialog shows it. */
export class InterfaceGrantApplyError extends Error {
  /** The server-built sentence the dialog shows (never a caught error's text; D105 errors/raw-error). */
  readonly text: string;
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = 'InterfaceGrantApplyError';
    this.text = message;
  }
}

/** The approved grant, ready to write once the approval itself went through. */
export interface PreparedInterfaceGrant {
  ask: InterfaceGrantAsk;
  tools: string[];
  expiresAt: number | null;
  appScope: string | undefined;
}

/**
 * Check the owner's choice for an `interface.grant` record BEFORE it is
 * approved: the ticked tools are a non-empty subset of what the record
 * requested (never more), the expiry is an offered option (Custom at least a
 * minute ahead), and the bindings it was asked under still hold (the same
 * consumer and provider installations, still declared, still delegable, the
 * kept tools still offered and not never-delegable). Throws
 * InterfaceGrantApplyError; the record then stays pending.
 */
export async function prepareInterfaceGrant(
  deps: InterfaceGrantDeps, record: ApprovalRecord, choice: unknown, now = deps.now(),
): Promise<PreparedInterfaceGrant> {
  const ask = recordAsk(record);
  if (!ask) throw new InterfaceGrantApplyError(409, 'mismatch', 'This request does not hold a valid interface grant.');
  const offered = record.display.choices;
  if (!offered?.items || !offered.expiry) throw new InterfaceGrantApplyError(409, 'mismatch', 'This request offers no choices.');
  let chosen: { items?: string[]; expiresAt?: number | null };
  try {
    chosen = core.validateChoice(offered, ask.tools, choice, now);
  } catch (err) {
    if (err instanceof core.ApprovalChoiceError) throw new InterfaceGrantApplyError(400, err.code, err.message);
    throw err;
  }
  const tools = chosen.items ?? [];
  const facts = await grantFacts(deps, ask.consumer, ask.provider, ask.interface);
  if (!facts.enabled) throw new InterfaceGrantApplyError(403, 'interface-grants-disabled', 'Interface grants are switched off in the security options.');
  if (facts.consumer.installationId !== ask.consumerInstallationId || facts.provider.installationId !== ask.providerInstallationId) {
    throw new InterfaceGrantApplyError(409, 'binding-changed', 'An app was reinstalled since it asked. Ask again.');
  }
  if (!facts.declared) throw new InterfaceGrantApplyError(409, 'interface-undeclared', 'The app no longer declares this interface. Ask again.');
  if (!facts.provider.delegable) throw new InterfaceGrantApplyError(409, 'not-delegable', 'The interface can no longer be granted.');
  const live = await offeredTools(deps, ask.provider, ask.interface, facts.provider.never);
  if (!live) throw new InterfaceGrantApplyError(503, 'provider-tools-unavailable', 'AuraOS could not read the provider\'s tools. Try again.');
  const names = new Set(live.map((t) => t.name));
  const gone = tools.find((t) => !names.has(t));
  if (gone !== undefined) throw new InterfaceGrantApplyError(409, 'tool-not-offered', `${gone} is no longer offered or may not be granted. Ask again.`);
  return { ask, tools, expiresAt: chosen.expiresAt ?? null, appScope: facts.consumer.scope };
}

/** The operator's choice (`aura approve`): its own, or every requested tool with the default expiry. */
export function operatorChoice(record: ApprovalRecord, choice: unknown): unknown {
  if (choice !== undefined) return choice;
  return { items: recordAsk(record)?.tools ?? [], expiry: { option: DEFAULT_GRANT_EXPIRY } };
}

/** Write the approved grant and audit it (after `store.approve` went through). */
export async function writeInterfaceGrant(
  deps: Pick<InterfaceGrantDeps, 'grants' | 'audit'>, prepared: PreparedInterfaceGrant, record: ApprovalRecord, by: core.ChangeAttribution,
): Promise<void> {
  const { ask, tools, expiresAt } = prepared;
  const permission = core.askPermission(ask);
  await deps.grants.grant(appSubject(ask.consumer), permission, {
    by, scope: core.userScope(ask.userId), ...(prepared.appScope ? { appScope: prepared.appScope } : {}),
    installationId: ask.consumerInstallationId,
    interface: { provider: ask.provider, name: ask.interface, kind: 'http/mcp', providerInstallationId: ask.providerInstallationId },
    tools, expiresAt, approval: record.id,
  });
  await audit(deps, {
    by, action: 'interface.grant.granted', target: core.grantAuditTarget(ask.consumer, permission), outcome: 'ok',
    detail: {
      consumer: ask.consumer, consumerInstallation: ask.consumerInstallationId,
      provider: ask.provider, providerInstallation: ask.providerInstallationId, interface: ask.interface,
      tools, requested: ask.tools.length, expiresAt: expiryText(expiresAt), user: ask.userId,
      approval: record.id, requestedBy: requesterSummary(record.requester),
    },
  });
}

// ── the sweeper (§2.9) ──────────────────────────────────────────────────────

export interface SweeperDeps {
  grants: Pick<core.GrantStore, 'expireDue' | 'revokeMatching'>;
  audit(entry: core.AuditInput): Promise<unknown>;
  /** Whether an app id is installed at all (any scope). */
  installed(appId: string): boolean;
}

/**
 * One sweep: announce the grants that passed `expiresAt` (GrantStore
 * `expireDue`: one `permissions:changed {expired}` each, so open streams
 * end), audit them, and revoke the interface grants of a provider that is
 * no longer installed. Returns what it did.
 */
export async function sweepInterfaceGrants(deps: SweeperDeps): Promise<{ expired: number; revoked: number }> {
  const expired = await deps.grants.expireDue();
  for (const g of expired) {
    await audit(deps, {
      by: { kind: 'system' }, action: 'interface.grant.expired', target: core.grantAuditTarget(g.subject.id, g.permission), outcome: 'ok',
      detail: { consumer: g.subject.id, permission: g.permission, expiresAt: expiryText(g.expiresAt), ...(g.scope.kind === 'user' ? { user: g.scope.id } : {}) },
    });
  }
  const revoked = await deps.grants.revokeMatching((g) => !!g.interface && !!core.parseInterfaceUsePermission(g.permission) && !deps.installed(g.interface.provider));
  for (const g of revoked) {
    await audit(deps, {
      by: { kind: 'system' }, action: 'interface.grant.revoked', target: core.grantAuditTarget(g.subject.id, g.permission), outcome: 'ok',
      detail: { consumer: g.subject.id, permission: g.permission, reason: 'provider-removed' },
    });
  }
  return { expired: expired.length, revoked: revoked.length };
}

/** Sweep now and every SWEEP_INTERVAL_MS. Returns the stop function. Never throws. */
export function startInterfaceGrantSweeper(deps: SweeperDeps, intervalMs = SWEEP_INTERVAL_MS): () => void {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try { await sweepInterfaceGrants(deps); } catch (err) { console.warn(`[interface-grants] sweep failed: ${(err as Error).message}`); }
    finally { running = false; }
  };
  void run();
  const timer = setInterval(() => { void run(); }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

export function liveSweeperDeps(): SweeperDeps {
  const svc = core.getAuthServices();
  return {
    grants: svc.grants,
    audit: (entry) => svc.audit.record(entry),
    installed: (appId) => {
      // Unreadable registry: keep the grant (it counts only on live facts anyway).
      try { return !!core.getAppManager().registry.getById(appId); } catch { return true; }
    },
  };
}
