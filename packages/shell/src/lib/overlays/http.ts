/**
 * Caller and error helpers for the overlay routes (pages/api/overlays). The
 * caller is `authenticate()`'s principal as it is (lib/auth.ts, the one
 * resolver; the App Host gateway signs a page's app and instance the same
 * way); who may call each route is the route access manifest's
 * (routeManifest.ts `overlays`).
 *
 *   an app instance (its token, or its page through the gateway) → the owner
 *       of the overlays it creates: `{appId, instanceId}` from the verified
 *       identity, never from the request;
 *   the signed-in user (the desktop) → the viewer: reads what its desktop
 *       draws, dismisses, reports interactions;
 *   anyone else (an API key, the host operator, anonymous) → refused: an
 *       overlay belongs to an app instance and is drawn on a user's desktop.
 */
import { authenticate } from '../auth.js';
import { errorResponse, failureResponse, jsonResponse } from '../appResponse.js';
import { OverlayError, type OverlayOwner, type OverlayViewer } from './service.ts';

export type OverlayCaller = { kind: 'app'; owner: OverlayOwner } | { kind: 'viewer'; viewer: OverlayViewer };

/** The verified principal as an overlay caller, or the refusal. */
export function overlayCallerOf(p: Record<string, unknown>): OverlayCaller | Response {
  if (p['kind'] === 'instance' && typeof p['appId'] === 'string' && typeof p['instanceId'] === 'string' && !p['delegation']) {
    return {
      kind: 'app',
      owner: { appId: p['appId'], instanceId: p['instanceId'], ...(typeof p['userId'] === 'string' ? { userId: p['userId'] } : {}) },
    };
  }
  if (p['kind'] === 'user' && typeof p['userId'] === 'string') {
    return { kind: 'viewer', viewer: { userId: p['userId'], ...(typeof p['role'] === 'string' ? { role: p['role'] } : {}) } };
  }
  return errorResponse(403, { error: 'forbidden', message: 'App overlays belong to an app instance and are drawn on a signed-in desktop' });
}

export async function overlayCaller(request: Request): Promise<OverlayCaller | Response> {
  const p = await authenticate(request);
  if (p instanceof Response) return p;
  return overlayCallerOf(p as unknown as Record<string, unknown>);
}

/** 403 for a caller of the wrong kind on this route. */
export function wrongCaller(what: string): Response {
  return errorResponse(403, { error: 'forbidden', message: what });
}

/** An OverlayError → its status and code; anything else → the shared failure answer (500, redacted for anyone but the owner). */
export async function overlayErrorResponse(ctx: { request: Request; locals?: App.Locals }, err: unknown): Promise<Response> {
  if (err instanceof OverlayError || (err as { name?: string })?.name === 'OverlayError') {
    const { code, message, details, status } = err as OverlayError; // the service's own words, for the app that called
    return jsonResponse({ error: code, message, ...(details !== undefined ? { details } : {}) }, status);
  }
  console.error('[overlays] route failed:', err);
  return failureResponse(ctx, err, { error: 'overlay-failed' });
}
