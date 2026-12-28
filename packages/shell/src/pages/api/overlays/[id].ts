import type { APIRoute } from 'astro';
import { errorResponse, jsonResponse } from '../../../lib/appResponse.js';
import { readJson } from '../../../lib/notificationCaller.js';
import { overlayCaller, overlayErrorResponse, wrongCaller } from '../../../lib/overlays/http.ts';
import { overlayService, overlayView } from '../../../lib/overlays/service.ts';

/**
 * One overlay (lib/overlays/service.ts). Another app's id answers 404, as if
 * it did not exist.
 *
 *   GET    an app instance: its own overlay, also for a minute after it went
 *          (`state: 'removed'`, `removedReason`) → OverlayState
 *   GET    ?waitFor=interaction[&after=<ms>]&timeout=<s ≤ 25, default 20>
 *          Long-poll: answers on the next interaction (`lastInteraction.at >
 *          after`), when the overlay goes, or after `timeout`. Header
 *          `X-Aura-Wait-Reason: interaction | removed | timeout`.
 *   PATCH  OverlayPatch (position, content, dismissible, blockOutside, ttlMs,
 *          group; null clears) → { overlay }. The app's own only; the result
 *          is validated as a whole again.
 *   DELETE an app instance: removes its own (reason `removed`) → { overlay }
 *          the signed-in desktop: the user dismisses it (reason `dismissed`)
 */
const MAX_WAIT_S = 25;
const DEFAULT_WAIT_S = 20;

export const GET: APIRoute = async ({ params, request, url, locals }) => {
  const caller = await overlayCaller(request);
  if (caller instanceof Response) return caller;
  if (caller.kind !== 'app') return wrongCaller('The desktop reads overlays with GET /api/overlays');
  const id = params['id'] ?? '';
  try {
    const svc = overlayService();
    const waitFor = url.searchParams.get('waitFor');
    if (waitFor === null) return jsonResponse(overlayView(svc.get(caller.owner, id)));
    if (waitFor !== 'interaction') return errorResponse(400, { error: 'invalid-request', category: 'invalid-input', message: "waitFor must be 'interaction'" });
    const raw = url.searchParams.get('timeout');
    const t = raw === null || raw === '' ? DEFAULT_WAIT_S : Number(raw);
    if (!Number.isFinite(t) || t < 0) return errorResponse(400, { error: 'invalid-request', category: 'invalid-input', message: 'timeout must be a number of seconds (0-25)' });
    const rawAfter = url.searchParams.get('after');
    const after = rawAfter === null || rawAfter === '' ? undefined : Number(rawAfter);
    if (after !== undefined && (!Number.isFinite(after) || after < 0)) return errorResponse(400, { error: 'invalid-request', category: 'invalid-input', message: 'after must be a timestamp in ms (lastInteraction.at)' });
    const r = await svc.waitFor(caller.owner, id, { ...(after !== undefined ? { after } : {}), timeoutMs: Math.min(t, MAX_WAIT_S) * 1000, signal: request.signal });
    const res = jsonResponse(overlayView(r.overlay));
    res.headers.set('X-Aura-Wait-Reason', r.reason);
    return res;
  } catch (err) {
    return overlayErrorResponse({ request, locals }, err);
  }
};

export const PATCH: APIRoute = async ({ params, request, locals }) => {
  const caller = await overlayCaller(request);
  if (caller instanceof Response) return caller;
  if (caller.kind !== 'app') return wrongCaller('Only the app that created an overlay changes it');
  const body = await readJson(request);
  if (body instanceof Response) return body;
  try {
    return jsonResponse({ overlay: overlayView(overlayService().update(caller.owner, params['id'] ?? '', body)) });
  } catch (err) {
    return overlayErrorResponse({ request, locals }, err);
  }
};

export const DELETE: APIRoute = async ({ params, request, locals }) => {
  const caller = await overlayCaller(request);
  if (caller instanceof Response) return caller;
  try {
    const svc = overlayService();
    const id = params['id'] ?? '';
    const o = caller.kind === 'app' ? svc.remove(caller.owner, id) : svc.dismiss(caller.viewer, id, 'dismissed');
    return jsonResponse({ overlay: caller.kind === 'app' ? overlayView(o) : { id: o.id, state: o.state, removedReason: o.removedReason } });
  } catch (err) {
    return overlayErrorResponse({ request, locals }, err);
  }
};
