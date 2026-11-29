/**
 * App composition (D104): the one-time handoffs of both levels, one
 * implementation (target resolution, the target and manifest checks, the
 * owner's approval that records the grant, the restricted code).
 *
 * `apps.view`: the one-time view handoff for a consuming app's server.
 *
 *   POST /api/app-hosts/view  {appId, desktop} | {host}
 *     → 200 {url, origin, host, appId, expiresAt}
 *       `url` is the target's `/_aura/handoff?code=…`; the consuming server
 *       redeems it once (no browser in between) and gets the restricted view
 *       cookie, which reads the target with GET/HEAD only (app-hosts.mjs)
 *     → 202 needs-approval: the owner decides in the AuraOS dialog (one click,
 *       `session`; D102 class deferrable); the caller sends the same request
 *       again with `X-Aura-Approval` and the grant is recorded
 *     → 4xx: the one error body (`AuraErrorBody`) with the hint
 *
 * Only an app instance's own token (its server or a sidecar), never a page,
 * the gateway or the owner's login: the credential never reaches a browser.
 *
 * `apps.embed`: the one-time embed handoff for a consuming app's PAGE.
 *
 *   POST /api/app-hosts/embed  {appId, path?}   (App Host gateway only)
 *     → 200 {url, origin, host, appId, expiresAt}
 *       `url` is `/_aura/handoff?code=…&next=<path>` on the pair's EMBED
 *       ORIGIN (owner decision 12): an App Host label of its own for this
 *       consumer installation and this target installation, resolving to the
 *       target's existing slot-1 instance. Redeemed in the frame, it sets the
 *       restricted app-embed cookie (host-only on that origin) for THIS
 *       browser's login session; only this consumer's App Host origins may
 *       frame it (`frame-ancestors`) while the grant stands and the target
 *       opts in, and its sockets close when that stops (app-hosts.mjs)
 *     → 202 needs-approval (one click, `session`; D102 class deferrable)
 *     → 4xx: the one error body with the hint (target not opted in, …)
 *
 * The decisions are server/app-view.mjs's and core auth/appAccess.ts's.
 */
import * as core from '@aura/core';
import type { AccessPrincipal, AuraErrorBody, GrantRecord, GrantScope, GrantSubject } from '@aura/core';
import { AURA_RESERVED_PATHS, buildAppHost } from '@aura/core/host-rules';
import type { ResolvedPrincipal } from './access/identify.ts';
import { appEmbedDisplay, appViewDisplay, type AppViewAsk } from './approvals/display.ts';
import { actionGate, json, liveApprovalDeps, presentedApproval, type ApprovalServiceDeps } from './approvals/service.ts';
import { errorResponse } from './appResponse.js';
import { EMBED_PERMISSION, VIEW_PERMISSION, liveAppView, type AppView } from '../../server/app-view.mjs';
import { safeReturnPath } from '../../server/app-host-auth.mjs';
import { classifyHost, edgeView, hostListed, originOf } from '../../server/host-policy.mjs';
import { gatewayClaimOf } from '../../server/gateway-identity.mjs';
import { parseAppHost } from '@aura/core/host-rules';

const MAX_BODY_BYTES = 4 * 1024;
const APP_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;

interface HostRecord {
  appId: string;
  installationId: string;
  state: string;
  instanceScope?: core.AppInstanceScope;
  slots: Array<{ slot: number; label: string; instanceId: string | null }>;
}

export interface AppViewRouteDeps extends ApprovalServiceDeps {
  resolve(request: Request): Promise<ResolvedPrincipal>;
  view: AppView;
  grants: {
    get(subject: GrantSubject, permission: string, scope: GrantScope): Promise<GrantRecord | null>;
    grant(subject: GrantSubject, permission: string, opts: {
      by: core.GrantedBy; appScope?: string; scope: GrantScope; installationId: string;
    }): Promise<{ record: GrantRecord }>;
  };
  registry: {
    listForApp(appId: string): Promise<HostRecord[]>;
    resolveLabel(label: string): Promise<{ status: string; record?: HostRecord; slot?: HostRecord['slots'][number] }>;
    /** D104 apps.embed: the embed label (its own origin) of this consumer installation framing this target installation. */
    mintEmbedLabel?(input: { binding: core.AppHostEmbedBinding; instanceScope: core.AppInstanceScope }): Promise<string>;
  };
  issueCode(input: {
    aud: string; label: string; installationId: string; appId: string; slot: number; userId: string; sid: string;
    returnPath: string; sessionExpiresAt: number; view?: core.AppHostViewClaim; appEmbed?: core.AppHostViewClaim;
  }): { code: string; expiresAt: number };
  now(): number;
  /** apps.embed: the verified App Host gateway claim of a page's request, or null. */
  gatewayClaim?(request: Request): { origin: string; label: string; sid?: string; userId?: string } | null | false;
  /** apps.embed: whether that login session is live for the user. */
  sessionLive?(sid: string, userId: string): Promise<unknown>;
}

export async function liveAppViewDeps(): Promise<AppViewRouteDeps> {
  const { appHostAuth } = await import('../../server/app-host-auth.mjs');
  return {
    ...liveApprovalDeps(),
    resolve: async (request) => (await import('./auth.ts')).resolveCaller(request),
    view: await liveAppView(),
    grants: core.getAuthServices().grants,
    registry: core.getAppHostServices().registry as unknown as AppViewRouteDeps['registry'],
    issueCode: (input) => appHostAuth().issueCode(input),
    now: Date.now,
    gatewayClaim: (request) => gatewayClaimOf(request),
    sessionLive: async (sid, userId) => {
      const services = await (await import('../../server/app-host-auth.mjs')).loadAppHostServices();
      return services ? services.sessionLive(sid, userId) : false;
    },
  };
}

const refuse = (e: core.AppAccessError): Response => errorResponse(e.status, core.appAccessErrorBody(e));

async function readBody(request: Request): Promise<Record<string, unknown> | null> {
  if (!/^application\/json\s*(;|$)/i.test(request.headers.get('content-type') ?? '')) return null;
  const text = await request.text().catch(() => null);
  if (text === null || text.length > MAX_BODY_BYTES) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch { return null; }
}

/** The target and the App Host to read it at: from an App Host address, or an app id plus the desktop host. */
async function resolveTarget(
  body: Record<string, unknown>, deps: AppViewRouteDeps,
): Promise<{ appId: string; record?: HostRecord; label?: string; base?: string } | { invalid: true } | { unknown: string }> {
  const { host, appId, desktop } = body;
  if (typeof host === 'string' && host) {
    const h = classifyHost(host);
    if (h.kind !== 'app' || !hostListed(h)) return { invalid: true };
    const found = await deps.registry.resolveLabel(h.label);
    if (found.status !== 'active' || !found.record || !found.slot) return { unknown: host };
    return { appId: found.record.appId, record: found.record, label: found.slot.label, base: h.base };
  }
  if (typeof appId !== 'string' || !APP_ID_RE.test(appId) || typeof desktop !== 'string' || !desktop) return { invalid: true };
  const d = classifyHost(desktop);
  if (d.kind !== 'shell' || d.internal || !hostListed(d)) return { invalid: true };
  return { appId, base: desktop.trim().toLowerCase() };
}

export async function requestAppView(request: Request, deps: AppViewRouteDeps, peer?: string): Promise<Response> {
  const r = await deps.resolve(request);
  if (r.rejected) return json({ error: 'invalid-credential' }, 401);
  const p = r.principal;
  if (p.kind !== 'instance' || r.via !== 'instance-token') return refuse(core.appAccessError('server-only'));
  const consumer = p.appId;
  const consumerName = deps.appName(consumer) ?? consumer;
  const body = await readBody(request);
  if (!body) return refuse(core.appAccessError('invalid-request', { consumer, consumerName }));
  // apps.embed is the page's (requestAppEmbed): this server route never frames.
  if (body['level'] === 'embed') return refuse(core.appAccessError('page-only', { consumer, consumerName, permission: EMBED_PERMISSION }));
  if (typeof body['level'] === 'string' && body['level'] !== 'view') {
    return refuse(core.appAccessError('level-not-available', { consumer, consumerName, permission: `apps.${String(body['level']).slice(0, 32)}` }));
  }
  const t = await resolveTarget(body, deps);
  if ('invalid' in t) return refuse(core.appAccessError('invalid-request', { consumer, consumerName }));
  if ('unknown' in t) return refuse(core.appAccessError('target-unknown', { consumer, consumerName, target: t.unknown }));
  const target = t.appId;
  const ctx = { consumer, consumerName, target };

  const blocked = deps.view.targetRefusal(consumer, target, { consumerName });
  if (blocked) return refuse(blocked);
  if (!deps.view.declares(consumer)) return refuse(core.appAccessError('not-declared', ctx));
  if (!p.userId) return refuse(core.appAccessError('no-user', ctx));

  // The target's current installation and the App Host label of its first slot (or the label named).
  const targetInstallation = (await deps.view.binding(target)).installationId;
  const record = t.record ?? (await deps.registry.listForApp(target))
    .find((rec) => rec.state === 'active' && rec.installationId === targetInstallation);
  if (!record || record.installationId !== targetInstallation) return refuse(core.appAccessError('target-no-app-host', ctx));
  const slot = t.label ? record.slots.find((s) => s.label === t.label) : (record.slots.find((s) => s.slot === 1) ?? record.slots[0]);
  const appHost = slot && t.base ? buildAppHost(slot.label, t.base) : null;
  if (!slot || !appHost) return refuse(core.appAccessError('target-no-app-host', ctx));

  const granted = await grantOrAsk(request, deps, p as AccessPrincipal, VIEW_PERMISSION, { ...ctx, targetInstallation: record.installationId });
  if (granted instanceof Response) return granted;
  const { rec, binding } = granted;

  // The audience is the address this caller reaches the shell by, with the target's App Host name.
  const edge = edgeView({ peer, header: (name: string) => request.headers.get(name) });
  const origin = originOf(edge.scheme, appHost);
  const now = deps.now();
  const { code, expiresAt } = deps.issueCode({
    aud: origin, label: slot.label, installationId: targetInstallation, appId: target, slot: slot.slot,
    userId: p.userId, sid: `view:${p.instanceId}`, returnPath: '/',
    sessionExpiresAt: now + core.APP_VIEW_CREDENTIAL_TTL_MS,
    view: { by: consumer, byInstallation: binding.installationId!, grantedAt: rec.grantedAt },
  });
  const url = new URL(AURA_RESERVED_PATHS.handoff, origin);
  url.searchParams.set('code', code);
  return json({ url: url.href, origin, host: appHost, appId: target, codeExpiresAt: expiresAt, expiresAt: now + core.APP_VIEW_CREDENTIAL_TTL_MS });
}

type AccessLevelPermission = typeof VIEW_PERMISSION | typeof EMBED_PERMISSION;

/**
 * The consumer's grant of `permission` for the target's current installation,
 * or the response that stands in for it: the owner's approval (202, one click,
 * D102 class deferrable) which records the grant on the repeated request, or
 * 503 while the consumer has no installation record. One implementation for
 * every level (D104).
 */
async function grantOrAsk(
  request: Request, deps: AppViewRouteDeps, p: AccessPrincipal, permission: AccessLevelPermission,
  ctx: { consumer: string; consumerName: string; target: string; targetInstallation: string },
): Promise<Response | { rec: GrantRecord; binding: { scope?: string; installationId: string | null } }> {
  const { consumer, consumerName, target, targetInstallation } = ctx;
  const binding = await deps.view.binding(consumer);
  if (!binding.installationId) return json({ error: 'unavailable', message: `${consumerName} has no installation record yet; restart it.` }, 503);

  const subject: GrantSubject = { kind: 'app', id: consumer };
  const rec = await deps.grants.get(subject, permission, core.appTargetScope(target, targetInstallation));
  if (rec && core.appAccessCounts(rec, binding, targetInstallation)) return { rec, binding };
  const ask: AppViewAsk = { consumer, consumerInstallation: binding.installationId, target, targetInstallation };
  const gate = actionGate(deps, p, { approvalId: presentedApproval(request) });
  if (!(await gate.allows(permission, ask))) {
    const why = core.appAccessErrorBody(core.appAccessError(rec ? 'grant-stale' : 'not-granted', { consumer, consumerName, target, permission }));
    const facts: Partial<AuraErrorBody> = { message: why.message, reason: why.reason, hint: why.hint, docs: why.docs, permission: why.permission, holder: why.holder, target };
    const display = permission === EMBED_PERMISSION ? appEmbedDisplay : appViewDisplay;
    return gate.needsApproval({
      action: permission, payload: ask, level: 'session',
      display: (by) => display(ask, consumerName, deps.appName(target) ?? target, by),
    }, facts);
  }
  const decided = gate.consumed()?.decidedBy;
  const by = decided?.kind === 'user' ? core.userAttribution({ userId: decided.userId, sessionId: decided.sessionId }) : core.operatorAttribution();
  const record = (await deps.grants.grant(subject, permission, {
    by, scope: core.appTargetScope(target, targetInstallation), installationId: binding.installationId,
    ...(binding.scope ? { appScope: binding.scope } : {}),
  })).record;
  try {
    await deps.audit({
      by, action: `${permission}-granted`, target: `app:${target}`, outcome: 'ok',
      detail: { consumer, target, approval: gate.consumed()?.id },
    });
  } catch { /* the audit trail must not fail the request */ }
  return { rec: record, binding };
}

/**
 * `POST /api/app-hosts/embed {appId, path?}` (D104 `apps.embed`), from the
 * consuming app's PAGE through its App Host gateway: a one-time code that
 * signs THIS browser in to the target's App Host, framed, for the user whose
 * App Host session the gateway checked. See the file header.
 */
export async function requestAppEmbed(request: Request, deps: AppViewRouteDeps): Promise<Response> {
  const r = await deps.resolve(request);
  if (r.rejected) return json({ error: 'invalid-credential' }, 401);
  const p = r.principal;
  const claim = deps.gatewayClaim?.(request) ?? null;
  if (p.kind !== 'instance' || r.via !== 'gateway' || !claim || typeof claim.sid !== 'string' || !claim.sid) {
    return refuse(core.appAccessError('page-only', { permission: EMBED_PERMISSION, ...(p.kind === 'instance' ? { consumer: p.appId } : {}) }));
  }
  const consumer = p.appId;
  const consumerName = deps.appName(consumer) ?? consumer;
  const base = { consumer, consumerName, permission: EMBED_PERMISSION };
  const body = await readBody(request);
  const appId = body?.['appId'];
  const path = body?.['path'] === undefined ? '/' : safeReturnPath(body['path']);
  if (!body || typeof appId !== 'string' || !APP_ID_RE.test(appId) || !path) return refuse(core.appAccessError('invalid-request', base));
  const target = appId;
  const ctx = { ...base, target };

  const blocked = deps.view.targetRefusal(consumer, target, { consumerName, permission: EMBED_PERMISSION });
  if (blocked) return refuse(blocked);
  if (!deps.view.declares(consumer, EMBED_PERMISSION)) return refuse(core.appAccessError('not-declared', ctx));
  // The user in the frame is the one whose App Host session the gateway checked: still signed in.
  const userId = claim.userId ?? p.userId;
  if (!userId || userId !== p.userId) return refuse(core.appAccessError('no-user', ctx));
  // Owner decision 3 (2026-11-29): embed is the owner's in the alpha; a member's page is refused before anything is asked.
  if (!(await deps.view.isOwner(userId))) return refuse(core.appAccessError('owner-only', ctx));
  if (!(await deps.sessionLive?.(claim.sid, userId))) return json({ error: 'session-ended', message: 'Your AuraOS sign-in ended; sign in again.' }, 401);

  // The desktop this page runs under, from the claim's own App Host origin (never the body).
  let scheme: string | null = null;
  let desktop: string | null = null;
  try {
    const u = new URL(claim.origin);
    const parsed = parseAppHost(u.host);
    if (parsed) { scheme = u.protocol.slice(0, -1); desktop = parsed.base; }
  } catch { desktop = null; }
  if (!scheme || !desktop) return refuse(core.appAccessError('target-no-app-host', ctx));

  const targetInstallation = (await deps.view.binding(target)).installationId;
  const record = targetInstallation ? (await deps.registry.listForApp(target))
    .find((rec) => rec.state === 'active' && rec.installationId === targetInstallation) : undefined;
  const slot = record ? record.slots.find((s) => s.slot === 1) : undefined;
  if (!targetInstallation || !record || !slot || !record.instanceScope || !deps.registry.mintEmbedLabel) {
    return refuse(core.appAccessError('target-no-app-host', ctx));
  }

  const granted = await grantOrAsk(request, deps, p as AccessPrincipal, EMBED_PERMISSION, { ...ctx, targetInstallation });
  if (granted instanceof Response) return granted;
  const { rec, binding } = granted;

  // The pair's own origin: minted once, retired with the grant or either installation.
  let label: string;
  try {
    label = await deps.registry.mintEmbedLabel({
      binding: { targetAppId: target, targetInstallationId: targetInstallation, consumerAppId: consumer, consumerInstallationId: binding.installationId! },
      instanceScope: record.instanceScope,
    });
  } catch {
    return refuse(core.appAccessError('target-no-app-host', ctx));
  }
  const appHost = buildAppHost(label, desktop);
  if (!appHost) return refuse(core.appAccessError('target-no-app-host', ctx));

  const origin = originOf(scheme, appHost);
  const now = deps.now();
  const expiresAt = now + core.APP_EMBED_CREDENTIAL_TTL_MS;
  const { code, expiresAt: codeExpiresAt } = deps.issueCode({
    aud: origin, label, installationId: targetInstallation, appId: target, slot: slot.slot,
    userId, sid: claim.sid, returnPath: path, sessionExpiresAt: expiresAt,
    appEmbed: { by: consumer, byInstallation: binding.installationId!, grantedAt: rec.grantedAt },
  });
  const url = new URL(AURA_RESERVED_PATHS.handoff, origin);
  url.searchParams.set('code', code);
  url.searchParams.set('next', path);
  return json({ url: url.href, origin, host: appHost, appId: target, codeExpiresAt, expiresAt });
}
