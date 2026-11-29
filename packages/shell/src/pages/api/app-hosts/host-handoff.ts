import type { APIRoute } from 'astro';
import * as core from '@aura/core';
import { AURA_RESERVED_PATHS, buildAppHost, parseAppHost } from '@aura/core/host-rules';
import { jsonResponse } from '../../../lib/appResponse.js';
import { gatewayInstance } from '../../../lib/access/identify.ts';
import { appHostAuth, loadAppHostServices, safeReturnPath } from '../../../../server/app-host-auth.mjs';
import { gatewayClaimOf } from '../../../../server/gateway-identity.mjs';
import { originOf } from '../../../../server/host-policy.mjs';
import { manifestHostLabel, manifestHostSignInAllowed, resolveManifestHost } from '../../../../server/manifest-hosts.mjs';

const MAX_BODY_BYTES = 4 * 1024;

/**
 * Sign this browser in to one of the calling instance's own manifest hosts
 * (D11, server/manifest-hosts.mjs), such as the page of its sidecar. App Host
 * gateway only: the code is bound to that host's label for the caller's slot
 * (D19), to the caller's instance, and to the owner session of the caller's
 * own host cookie, and works once, on that exact origin. Owner only for the
 * alpha: the session's role (its record, never a claim field) must pass
 * `manifestHostSignInAllowed`, else 403 `manifest-host-owner-only`.
 *
 *   POST {name, path?} → {url, origin}
 *
 * `url` is the host's `/_aura/handoff`, continuing to `path` (default `/`).
 * The cookie it sets opens that host only: no gateway, no runtime, no app
 * session, no instance token, no owner claim (server/app-hosts.mjs).
 */
export const POST: APIRoute = async ({ request }) => {
  const mgr = core.getAppManager();
  const claim = gatewayClaimOf(request);
  const inst = gatewayInstance(request, mgr);
  if (!claim || !inst || inst === 'invalid' || typeof claim.sid !== 'string' || !claim.sid) {
    return jsonResponse({ error: 'app-host-only', message: 'Ask for a host sign-in from the app\'s own App Host page.' }, 403);
  }
  if (Number(request.headers.get('content-length') ?? 0) > MAX_BODY_BYTES) return jsonResponse({ error: 'invalid-request' }, 400);
  const body = await request.json().catch(() => null) as { name?: unknown; path?: unknown } | null;
  const name = body?.name;
  const returnPath = safeReturnPath(body?.path ?? '/');
  if (typeof name !== 'string' || !returnPath) return jsonResponse({ error: 'invalid-request' }, 400);
  const spec = (mgr.getManifest(inst.appId)?.hosts ?? []).find((h) => h.name === name);
  if (!spec) {
    return jsonResponse({ error: 'not-declared', message: `This app declares no accepted host '${name}' in its manifest hosts[].` }, 404);
  }

  try {
    const services = await loadAppHostServices();
    if (!services) return jsonResponse({ error: 'unavailable' }, 503);
    const live = await services.sessionLive(claim.sid, claim.userId);
    if (!live) return jsonResponse({ error: 'session-ended' }, 401);
    if (!manifestHostSignInAllowed(live.role)) {
      return jsonResponse({ error: 'manifest-host-owner-only', message: 'Only the owner can sign in to an app\'s extra hosts for now.' }, 403);
    }
    // The caller's own slot, as the registry holds it now.
    const own = await services.registry.resolveLabel(claim.label);
    if (own.status !== 'active' || own.record.installationId !== claim.installationId || own.slot.instanceId !== inst.instanceId) {
      return jsonResponse({ error: 'slot-not-assigned' }, 409);
    }
    const label = manifestHostLabel(spec.name, own.slot.slot);
    if (!label) return jsonResponse({ error: 'no-host-for-slot' }, 409);
    // The router must read this label as exactly this host of this slot, and no registry label may hold it.
    const reading = resolveManifestHost(mgr.getManifests().map((manifest) => ({ manifest })), label);
    if (!reading || reading.app.manifest.id !== inst.appId || reading.host.name !== spec.name || reading.slot !== own.slot.slot) {
      return jsonResponse({ error: 'host-ambiguous' }, 409);
    }
    if ((await services.registry.resolveLabel(label)).status !== 'unknown') return jsonResponse({ error: 'host-taken' }, 409);

    let origin: string | null = null;
    try {
      const u = new URL(claim.origin);
      const parsed = parseAppHost(u.host);
      const host = parsed ? buildAppHost(label, parsed.base) : null;
      origin = host ? originOf(u.protocol.slice(0, -1), host) : null;
    } catch { origin = null; }
    if (!origin) return jsonResponse({ error: 'no-app-hosts' }, 409);

    const { code } = appHostAuth().issueCode({
      aud: origin, label, installationId: own.record.installationId, appId: inst.appId, slot: own.slot.slot,
      userId: claim.userId, sid: claim.sid, returnPath, sessionExpiresAt: null,
      host: { name: spec.name, instanceId: inst.instanceId },
    });
    const url = new URL(AURA_RESERVED_PATHS.handoff, origin);
    url.searchParams.set('code', code);
    url.searchParams.set('next', returnPath);
    return jsonResponse({ url: url.href, origin });
  } catch (err) {
    console.warn(`[app-hosts] host handoff failed: ${(err as Error)?.name ?? 'error'}`);
    return jsonResponse({ error: 'unavailable' }, 503);
  }
};
