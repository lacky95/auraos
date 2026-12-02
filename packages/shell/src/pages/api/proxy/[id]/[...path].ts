import { APP_HOST_ROUTE_HEADER, lifecycleRequestPath } from '@aura/core/host-rules';
import type { APIContext, APIRoute } from 'astro';
import { browserDocumentRequest, plainProxyPath } from '../../../../../server/host-policy.mjs';
import { dropServiceWorkerScope, stripShellCredentials } from '../../../../../server/shell-credentials.mjs';
import { getAppManager, operationalBlockOf, resolveProxyConfig, INTERFACE_PATH_KINDS, RELAY_CLAIM_HEADER } from '@aura/core';
import type { AccessPrincipal } from '@aura/core';
import { relayCaller, relayClaimFor, relayGrantNoteFor, releaseRelayNote, type RelaySigner } from '../../../../lib/access/relay.ts';
import { actingUser, liveOpenInterface, liveProtectedProvider } from '../../../../lib/access/decide.ts';
import { OWNER_AGENT_APPS, OWNER_UPSTREAM_APPS, SESSION_HOST_APPS, bearerToken } from '../../../../lib/access/identify.ts';
import { dropGrantNotes, grantInterfaceAt, interfaceGrantFor, recheckInterfaceGrant } from '../../../../lib/access/interfaceGrants.ts';
import type { AccessVia, VerifiedIdentity } from '../../../../lib/access/types.ts';
import { requestUserId } from '../../../../lib/userContext.ts';
import { errorResponse } from '../../../../lib/appResponse.js';
import { resolveCaller } from '../../../../lib/auth.ts';
import {
  auditRefusal, checkMcpRequest, delegatedSessions, forwardDelegated, liveDelegationDeps,
  type GrantRef, type McpPlan,
} from '../../../../lib/access/mcpDelegation.ts';

/**
 * The machine proxy: a call to a running app's server, for machine callers
 * only. Agents' MCP URLs (`/api/proxy/com.aura.docs/mcp`), lifecycle probes,
 * one app's server calling another, the shell's own fetches.
 *
 * Path param `id` may be either:
 *   - a bare appId (e.g. "com.aura.terminal") — the first running instance
 *   - an instanceId (e.g. "com.aura.terminal-2") — that exact backend process
 *
 * The `/api/proxy/<id>` prefix is stripped, and the body passes through
 * untouched. An app's `/api/lifecycle/*` routes are the kernel's alone (the
 * runner calls them directly, with the lifecycle token): refused here. It is never executable browser content on the shell's origin
 * (D40, D43): a navigation or frame load is refused, responses carry no
 * cookies and a `sandbox` policy. An app's pages are served on its own App
 * Host (server/app-hosts.mjs).
 *
 * D112: a caller the gate let through by an interface grant
 * (`locals.access.grant`) is a granted MCP client: its JSON-RPC is checked
 * and its answers filtered (lib/access/mcpDelegation.ts), never forwarded
 * raw. Any other app instance never reaches an owner-agent app's server.
 */
export const ALL: APIRoute = async (ctx) => machineOnly(dropServiceWorkerScope(await forward(ctx)));

/**
 * appId → in-flight cold-start. Collapses concurrent cold calls (e.g. several
 * MCP clients initializing at once) into a single AppManager.start(), which
 * resolves only once the instance is resumed with a port — no state polling
 * needed. Capped so a wedged start can't hold every later request hostage.
 */
const coldStarts = new Map<string, Promise<unknown>>();
const COLD_START_TIMEOUT_MS = 30_000;

function ensureInstance(mgr: ReturnType<typeof getAppManager>, appId: string, userId: string | null = null): Promise<unknown> {
  // A session host starts for its user (D69): one cold start per app and user.
  const key = userId ? `${appId}\0${userId}` : appId;
  let p = coldStarts.get(key);
  if (!p) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const started = userId ? mgr.start(appId, { userId }) : mgr.start(appId);
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out after ${COLD_START_TIMEOUT_MS}ms`)), COLD_START_TIMEOUT_MS);
    });
    p = Promise.race([started, timeout])
      .finally(() => { clearTimeout(timer); coldStarts.delete(key); });
    started.catch(() => {}); // the race surfaces the rejection; keep the loser from tripping unhandledRejection
    coldStarts.set(key, p);
  }
  return p;
}

function jsonError(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

/**
 * Whatever the app answered, the browser can't run it on the shell's origin:
 * no cookie for the shell's origin, no sniffing, a sandboxed opaque origin if
 * it is ever rendered, and no cross-origin embedding.
 */
function machineOnly(res: Response): Response {
  try {
    res.headers.delete('set-cookie');
    res.headers.set('Content-Security-Policy', 'sandbox');
    res.headers.set('X-Content-Type-Options', 'nosniff');
    res.headers.set('Cross-Origin-Resource-Policy', 'same-origin');
    return res;
  } catch {
    // Immutable headers: copy into a response we own.
    const headers = new Headers(res.headers);
    headers.delete('set-cookie');
    headers.set('Content-Security-Policy', 'sandbox');
    headers.set('X-Content-Type-Options', 'nosniff');
    headers.set('Cross-Origin-Resource-Policy', 'same-origin');
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  }
}

/** The grant the gate let this caller through on (decide `allow('interface-grant')`, `enforce` only), if any. */
const grantOf = (access: VerifiedIdentity | undefined): GrantRef | null => access?.grant ?? null;

/** The proxy's delegated-call dependencies over the live AppManager. */
const delegationDeps = () =>
  liveDelegationDeps((call, ref, op) => relayGrantNoteFor(getAppManager() as unknown as RelaySigner, call, ref, op), dropGrantNotes);

/**
 * D112: the interface grant an app instance's call to an owner-agent app's
 * or a protected provider's (owner 2026-12-02 §2) server rides on, or null. In `enforce` the gate decided it
 * (`locals.access.grant`); otherwise (`report`, or no verdict) the one
 * resolver is asked here, so the call is judged the same in every mode and
 * fails closed: an app instance reaches such a server ONLY by a grant.
 * Owner-level callers (the owner, the operator, an owner agent), users, and
 * a protected provider's own instance are not this path (`applies: false`).
 */
async function delegatedCall(
  request: Request, access: VerifiedIdentity | undefined, target: string | null, path: string,
): Promise<{ applies: false } | { applies: true; grant: GrantRef | null }> {
  if (!target) return { applies: false };
  const given = grantOf(access);
  if (given) return { applies: true, grant: given };
  let who: { principal: AccessPrincipal; via: AccessVia } | null = access ?? null;
  if (!who) {
    try {
      const r = await resolveCaller(request);
      who = r.rejected ? null : { principal: r.principal, via: r.via as AccessVia };
    } catch {
      who = null;
    }
    // No verdict and none to be had: an unverifiable credential is no grant (fails closed below only for an app).
    if (!who) return bearerToken(request) !== null ? { applies: true, grant: null } : { applies: false };
  }
  const p = who.principal;
  if (p.kind !== 'instance' || OWNER_AGENT_APPS.has(p.appId)) return { applies: false };
  if (p.appId === target && !p.sidecar && !p.delegation) return { applies: false };
  return { applies: true, grant: await interfaceGrantFor(p, who.via, target, path) };
}

const forward = async ({ params, request, locals }: APIContext): Promise<Response> => {
  const id   = params['id'];
  const path = params['path'] ?? '';

  if (!id) return jsonError(400, { error: 'missing-instance-id' });
  // H1: the upstream must get the path the access rules judged.
  if (!plainProxyPath(new URL(request.url).pathname)) return jsonError(400, { error: 'unplain-proxy-path' });

  // A browser loading this as a page, frame or worker: never on this origin.
  if (browserDocumentRequest(request.method, (name: string) => request.headers.get(name) ?? undefined)) {
    return jsonError(403, {
      error: 'browser-document-refused',
      message: 'App pages open on their App Host, from the AuraOS desktop. /api/proxy serves machine calls only.',
    });
  }

  // Lifecycle hooks and health belong to the kernel's runner, never a caller.
  const reqUrl = new URL(request.url);
  const upstreamPrefix = `/api/proxy/${id}/`;
  const forwardPath = reqUrl.pathname.startsWith(upstreamPrefix)
    ? reqUrl.pathname.slice(upstreamPrefix.length)
    : path;
  if (lifecycleRequestPath('/' + forwardPath) !== null || lifecycleRequestPath('/' + path) !== null) {
    return jsonError(403, {
      error: 'lifecycle-path-refused',
      message: 'An app\'s /api/lifecycle routes are called by AuraOS only.',
    });
  }

  // D112: an app instance reaches an owner-agent app's or a protected provider's server only by an interface
  // grant, and its MCP request is checked before anything starts or is forwarded (decide refuses it first in `enforce`).
  const protectedApp = protectedAppOf(id, `/${forwardPath}${reqUrl.search}`);
  const delegated = await delegatedCall(request, locals?.access, protectedApp, `/${forwardPath}${reqUrl.search}`);
  const grant = delegated.applies ? delegated.grant : null;
  if (delegated.applies && !grant) {
    return jsonError(403, {
      error: protectedApp && OWNER_AGENT_APPS.has(protectedApp) ? 'owner-agent-upstream' : 'protected-upstream',
      message: `${id} is reachable for an app only through an interface grant.`,
    });
  }
  let plan: McpPlan | null = null;
  if (grant) {
    const checked = await checkMcpRequest(request, grant, delegatedSessions);
    if (!checked.ok) {
      await auditRefusal(delegationDeps(), grant, checked.reason, checked.tool);
      return checked.response;
    }
    plan = checked.plan;
  }

  const mgr = getAppManager();
  // Prefer a live exact-instanceId match; fall back to the first non-dead
  // instance of the bare appId. Skipping error/destroyed instances avoids
  // routing to a stale port that the PortAllocator may have already handed
  // to another app.
  const isLive = (state: string) =>
    state !== 'error' && state !== 'destroyed' && state !== 'destroying';

  // Resolution rules:
  //   - Exact instanceId match: serve it (even if it's a pool member — that
  //     only happens when something inside the AppManager hands the id out,
  //     e.g. immediately after claimFromPool returns).
  //   - Bare appId match: pick a USER-OWNED live instance (skip inPool=true),
  //     never a pool member that hasn't been handed over yet, nor a preview
  //     (Track P: it is reached by its own instance id and App Host only).
  //   - A session host (the System Terminal, D69) by its bare appId: the
  //     caller's own instance only, started for the caller when it has none.
  //     An exact instance id was checked against the caller by the access
  //     rule (decide.ts `sessionHostReachable`).
  //   - I.2 (D82): a member reaches only its own instances of any app (the
  //     gate checked a named one; a bare appId picks, or cold-starts, the
  //     member's own).
  const principal = locals?.access?.principal;
  const memberId = principal?.kind === 'user' && principal.role !== 'owner' ? principal.userId : null;
  const sessionUser = SESSION_HOST_APPS.has(id)
    ? (principal ? actingUser(principal) : await requestUserId(request))
    : memberId;
  if (SESSION_HOST_APPS.has(id) && !sessionUser) {
    return jsonError(403, { error: 'not-session-owner', message: `${id} instances are user sessions: call as the user whose session it is` });
  }
  const mine = (i: { owner?: string }) => sessionUser === null || i.owner === sessionUser;
  const exact = mgr.getInstance(id);
  // An instance in a maintenance start (D108 A3: an update's new code before its onUpdate) gets no traffic.
  let instance = exact && !exact.maintenance && isLive(exact.state) && mine(exact)
    ? exact
    : mgr.getInstancesByApp(id).find((i) => !i.inPool && !i.preview && !i.maintenance && isLive(i.state) && i.port != null && mine(i));

  if (!instance?.port) {
    // Cold-start: a bare-appId request for a path the app's manifest declares
    // as a provided interface (e.g. the terminal's /mcp/terminal) starts an
    // instance instead of 503ing — the app-level interface alias in the
    // registry promises exactly this. The provides gate keeps stray probes
    // from spawning containers, and an exact-instanceId request for a dead
    // instance stays 503 (getManifest only resolves bare appIds) rather than
    // silently becoming a different instance.
    const coldManifest = mgr.getManifest(id);
    const reqPath = '/' + path;
    const servesPath = coldManifest?.provides.some((p) =>
      INTERFACE_PATH_KINDS.has(p.kind)
      && (reqPath === p.address || reqPath.startsWith(p.address + '/')));
    if (servesPath) {
      try {
        await ensureInstance(mgr, id, sessionUser);
        instance = mgr.getInstancesByApp(id)
          .find((i) => !i.inPool && !i.preview && !i.maintenance && isLive(i.state) && i.port != null && mine(i));
      } catch (err) {
        // The start gate (D48, D108): never started; say why (its D105 body).
        const blocked = operationalBlockOf(err);
        if (blocked) return errorResponse(409, blocked);
        console.error(`[proxy] cold-start of ${id} failed: ${(err as Error).message}`);
      }
    }
    if (!instance?.port) return jsonError(503, { error: 'not-ready', id });
  }

  // Services are headless by contract. The OS exposes their API surface
  // (lifecycle, content providers, custom /api endpoints) here, but nothing
  // else, unless the manifest opens a protocol path (`proxy.exposeAllPaths`,
  // e.g. the registry's /v2/ for OCI clients).
  if (grant && instance.appId !== grant.provider) return jsonError(403, { error: 'wrong-provider' });

  const manifest = mgr.getManifest(instance.appId) ?? null;
  if (manifest?.componentType === 'service' && !resolveProxyConfig(manifest).exposeAllPaths
    && !path.startsWith('api/') && !path.startsWith('_aura_')) {
    return jsonError(403, {
      error: 'service-has-no-ui',
      message: `${instance.appId} is a service (componentType='service'). Only its /api/ paths are reachable here.`,
      appId: instance.appId,
      instanceId: instance.instanceId,
      blockedPath: '/' + path,
    });
  }

  // For container-sandbox instances, the upstream lives on the shared docker
  // network with a hostname like `aura-com.aura.terminal-3`. For PRoot-
  // sandbox instances it's 127.0.0.1. getUpstreamUrl encapsulates the choice.
  const up = mgr.getUpstreamUrl?.(instance.instanceId);
  const upHost = up?.host ?? 'localhost';
  const upPort = up?.port ?? instance.port;
  // Astro's `[...path]` param drops a trailing page-format extension (a
  // request for `.../blank.html` arrives as `.../blank`), so the forwarded
  // path comes from `reqUrl.pathname` (above), which keeps it.
  const targetUrl = `http://${upHost}:${upPort}/${forwardPath}${reqUrl.search}`;

  let relayOut: string | null = null;
  try {
    const headers = stripShellCredentials(new Headers(request.headers), 'proxy-http');
    headers.delete(APP_HOST_ROUTE_HEADER);
    headers.set('X-Aura-App-Id', instance.appId);
    headers.set('X-Aura-Instance-Id', instance.instanceId);
    // D89 B4: to an owner-agent app, the shell's relay claim (who it authorized), never the caller's credential.
    // D112: a granted call's claim carries the note `g` and is signed in forwardDelegated.
    const relay = grant ? null : relayClaimFor(mgr as unknown as RelaySigner, {
      appId: instance.appId, instanceId: instance.instanceId, method: request.method, path: `/${forwardPath}${reqUrl.search}`,
    }, relayCaller(locals?.access?.principal));
    // D113 Q13: a call to an `access: grant` interface always carries the shell's claim (the provider refuses
    // anything else); when none can be signed it is not forwarded at all.
    if (!grant && !relay && liveGrantInterfaceAt(instance.appId, `/${forwardPath}${reqUrl.search}`)) {
      return jsonError(503, { error: 'relay-unavailable', message: 'The provider cannot be reached right now.' });
    }
    if (relay) headers.set(RELAY_CLAIM_HEADER, relay);
    relayOut = relay;

    // Tell the app which origin the caller used, before we drop the Host
    // header, so absolute URLs it builds don't name `aura-<instance>:<port>`,
    // which exists only on aura-net. Standard names, so a framework behind a
    // reverse proxy picks them up with its normal config. X-Forwarded-Prefix
    // is deliberately NOT set: apps receive the prefix-stripped path.
    const fwdHost  = request.headers.get('host') ?? reqUrl.host;
    const fwdProto = reqUrl.protocol.replace(':', '');
    if (fwdHost) headers.set('X-Forwarded-Host', fwdHost);
    headers.set('X-Forwarded-Proto', fwdProto);
    const fwdPort = fwdHost?.includes(':') ? fwdHost.split(':').pop() : (fwdProto === 'https' ? '443' : '80');
    if (fwdPort) headers.set('X-Forwarded-Port', fwdPort);
    headers.delete('host');

    const gate = (upstream: Response): Response | null => identityGate(upstream, instance, id);
    if (grant && plan) {
      return await forwardDelegated({
        request, plan, grant, targetUrl, path: `/${forwardPath}${reqUrl.search}`, headers,
        instance: { appId: instance.appId, instanceId: instance.instanceId }, gate,
        stillLive: async () => (await recheckInterfaceGrant(grant)) !== null,
      }, delegationDeps());
    }

    // The caller's abort signal keeps streams (SSE, long-poll) alive exactly
    // as long as the caller does. 3xx goes back to the caller unchanged except
    // for its Location (below): a POST body is a stream undici can't replay.
    const hasBody = !['GET', 'HEAD'].includes(request.method);
    const upstream = await fetch(targetUrl, {
      method:  request.method,
      headers,
      body:    hasBody ? request.body : undefined,
      signal:  request.signal,
      redirect: 'manual',
      // @ts-expect-error Node fetch supports this
      duplex: 'half',
    });

    // P2: an owner-level note to a deputy lives exactly as long as this call (its response or stream, or an abort).
    const ended = () => releaseRelayNote(relayOut);
    const gated = gate(upstream);
    if (gated) { ended(); await upstream.body?.cancel().catch(() => {}); return gated; }

    // Node's fetch() decodes the body but keeps Content-Encoding; the length
    // no longer matches either.
    const outHeaders = new Headers(upstream.headers);
    outHeaders.delete('content-encoding');
    outHeaders.delete('content-length');

    // A redirect's Location must be one the caller can follow: upstream names
    // its own origin (`http://aura-<instance>:4002/…`) or root paths that
    // escape this prefix. Both go back under `/api/proxy/<id>/…`; an off-site
    // absolute URL (an OAuth provider, say) is left exactly as is.
    if (upstream.status >= 300 && upstream.status < 400) {
      const loc = upstream.headers.get('location');
      const proxyPrefix = `/api/proxy/${id}`;
      let next: string | null = null;
      if (loc?.startsWith('/') && !loc.startsWith('//')) next = loc;
      else if (loc && /^https?:\/\//i.test(loc)) {
        try {
          const u = new URL(loc);
          if (u.host === `${upHost}:${upPort}`) next = `${u.pathname}${u.search}${u.hash}`;
        } catch { /* malformed Location: leave it alone */ }
      }
      if (next !== null && !next.startsWith(`${proxyPrefix}/`) && next !== proxyPrefix) next = `${proxyPrefix}${next}`;
      if (next !== null) outHeaders.set('location', next);
    }

    if (!upstream.body) ended();
    return new Response(upstream.body ? wrapSafeStream(upstream.body, ended) : null, {
      status:  upstream.status,
      headers: outHeaders,
    });
  } catch (err) {
    releaseRelayNote(relayOut);
    if (isExpectedAbort(err)) return new Response(null, { status: 499 });
    console.error(`[proxy] fetch failed routing ${id} → ${targetUrl}: ${(err as Error).message}`);
    return jsonError(502, { error: 'upstream-failed', id });
  }
};

/**
 * The owner-upstream app (the owner agents, the Console) or protected
 * provider (owner 2026-12-02 §2, D113 `access: grant`) the proxy target `id`
 * (an app id or one of its instance ids) belongs to, or null. A protected
 * provider's open interface at exactly `path` (D113 `openInterfaceAt`) is not.
 */
function protectedAppOf(id: string, path: string): string | null {
  const isProtected = (appId: string) => OWNER_UPSTREAM_APPS.has(appId) || (liveProtectedProvider(appId) && !liveOpenInterface(appId, path));
  try {
    const appId = getAppManager().getInstance(id)?.appId ?? id;
    return isProtected(appId) ? appId : null;
  } catch {
    return id;   // fails closed: no app manager, no bare app token
  }
}

/** D113 Q13: `grantInterfaceAt` live; true (fail closed) when the app manager can't answer. */
function liveGrantInterfaceAt(appId: string, path: string): boolean {
  try { return grantInterfaceAt(appId, path, getAppManager() as unknown as Parameters<typeof grantInterfaceAt>[2]); } catch { return true; }
}

/**
 * Identity gate: the upstream must echo X-Aura-App-Id (and, when set, the
 * instance id) matching the instance we resolved against. A mismatch means
 * another process is squatting our port — refuse to forward.
 */
function identityGate(upstream: Response, instance: { appId: string; instanceId: string; port?: number | null }, id: string): Response | null {
  const declaredApp  = upstream.headers.get('x-aura-app-id');
  const declaredInst = upstream.headers.get('x-aura-instance-id');
  if (declaredApp && declaredApp !== instance.appId) {
    console.error(`[proxy] identity mismatch routing ${id}: expected appId=${instance.appId} but upstream on port ${instance.port} declared ${declaredApp}. Refusing to forward.`);
    try { upstream.body?.cancel(); } catch { /* ignore */ }
    return jsonError(502, { error: 'identity-mismatch', id });
  }
  if (declaredInst && declaredInst !== instance.instanceId) {
    console.error(`[proxy] instance-id mismatch routing ${id}: expected ${instance.instanceId} but upstream declared ${declaredInst}.`);
    try { upstream.body?.cancel(); } catch { /* ignore */ }
    return jsonError(502, { error: 'identity-mismatch', id });
  }
  return null;
}

/**
 * Wrap an upstream `ReadableStream` so that aborts / socket terminations
 * during forwarding don't bubble up as uncaught errors. These happen
 * constantly during normal operation — every time a caller drops an SSE
 * stream, the proxy aborts the upstream fetch, undici tears down the socket,
 * and the read throws `TypeError: terminated` or a `UND_ERR_SOCKET`. We close
 * the stream cleanly instead so the response pipeline doesn't log noise.
 */
function wrapSafeStream(body: ReadableStream<Uint8Array>, onEnd: () => void = () => {}): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) { onEnd(); controller.close(); return; }
        controller.enqueue(value);
      } catch (err) {
        onEnd();
        if (isExpectedAbort(err)) { controller.close(); return; }
        controller.error(err);
      }
    },
    cancel(reason) { onEnd(); reader.cancel(reason).catch(() => { /* ignore */ }); },
  });
}

function isExpectedAbort(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: string; code?: string; message?: string; cause?: { code?: string; name?: string } };
  if (e.name === 'AbortError') return true;
  if (e.code === 'UND_ERR_SOCKET' || e.code === 'UND_ERR_ABORTED') return true;
  if (typeof e.message === 'string' && /terminated|aborted|socket hang up/i.test(e.message)) return true;
  if (e.cause && (e.cause.code === 'UND_ERR_SOCKET' || e.cause.code === 'UND_ERR_ABORTED' || e.cause.name === 'AbortError')) return true;
  return false;
}
