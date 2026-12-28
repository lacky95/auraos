import type { APIRoute } from 'astro';
import { jsonResponse } from '../../../lib/appResponse.js';
import { readJson } from '../../../lib/notificationCaller.js';
import { overlayCaller, overlayErrorResponse, wrongCaller } from '../../../lib/overlays/http.ts';
import { overlayDesktopView, overlayService, overlayView } from '../../../lib/overlays/service.ts';

/**
 * App overlays (owner, 2026-12-23: the Shell Overlay API; lib/overlays/service.ts).
 *
 *   GET    an app instance: its own live overlays → { items }
 *          the signed-in desktop: every overlay it draws, with the app's name
 *          and icon for the attribution chip → { items }
 *   POST   OverlaySpec (core presentation/overlays.ts) → 201 { overlay }
 *          An app instance only, holding `shell.overlays` (requested and
 *          owner-granted; the route access manifest checks it). The owner is
 *          the verified instance. 400 invalid (details[]) or unknown anchor,
 *          429 over 8 live overlays per instance or the write rate, 503 while
 *          the running core predates the contract (restart pending).
 *   DELETE an app instance: removes its own (`?group=` one group) → { removed }
 *          the signed-in desktop: `?reason=force-hidden` hides every app
 *          overlay it draws (the force-hide shortcut) → { removed }
 */
export const GET: APIRoute = async ({ request, locals }) => {
  const caller = await overlayCaller(request);
  if (caller instanceof Response) return caller;
  try {
    const svc = overlayService();
    if (caller.kind === 'app') return jsonResponse({ items: svc.list(caller.owner).map(overlayView) });
    return jsonResponse({ items: svc.listForViewer(caller.viewer).map((o) => overlayDesktopView(o)) });
  } catch (err) {
    return overlayErrorResponse({ request, locals }, err);
  }
};

export const POST: APIRoute = async ({ request, locals }) => {
  const caller = await overlayCaller(request);
  if (caller instanceof Response) return caller;
  if (caller.kind !== 'app') return wrongCaller('An overlay belongs to an app instance: create it from the app (osClient.shell.overlays.create)');
  const body = await readJson(request);
  if (body instanceof Response) return body;
  try {
    return jsonResponse({ overlay: overlayView(overlayService().create(caller.owner, body)) }, 201);
  } catch (err) {
    return overlayErrorResponse({ request, locals }, err);
  }
};

export const DELETE: APIRoute = async ({ request, url, locals }) => {
  const caller = await overlayCaller(request);
  if (caller instanceof Response) return caller;
  try {
    const svc = overlayService();
    if (caller.kind === 'app') {
      const group = url.searchParams.get('group');
      return jsonResponse({ removed: svc.removeAll(caller.owner, group ? { group } : {}) });
    }
    if (url.searchParams.get('reason') !== 'force-hidden') return wrongCaller('The desktop hides every app overlay with ?reason=force-hidden, or dismisses one by its id');
    const all = svc.listForViewer(caller.viewer);
    for (const o of all) svc.dismiss(caller.viewer, o.id, 'force-hidden');
    return jsonResponse({ removed: all.length });
  } catch (err) {
    return overlayErrorResponse({ request, locals }, err);
  }
};
