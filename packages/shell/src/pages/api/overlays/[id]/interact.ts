import type { APIRoute } from 'astro';
import { jsonResponse } from '../../../../lib/appResponse.js';
import { readJson } from '../../../../lib/notificationCaller.js';
import { overlayCaller, overlayErrorResponse, wrongCaller } from '../../../../lib/overlays/http.ts';
import { overlayService } from '../../../../lib/overlays/service.ts';

/**
 * POST /api/overlays/<id>/interact: the desktop reports what the user did
 * with an overlay (lib/overlays/service.ts `interact`):
 *   { kind: 'button', id }               a native button
 *   { kind: 'action', id, data? }        `aura.overlay.action` from the overlay's own frame
 *   { kind: 'anchor-unavailable' | 'anchor-available' }
 * The signed-in desktop only: an app never reports interactions with its own
 * overlay. → { id, interaction }. The owning app hears it as
 * `overlay:interacted` on its stream and through `waitFor=interaction`.
 */
export const POST: APIRoute = async ({ params, request, locals }) => {
  const caller = await overlayCaller(request);
  if (caller instanceof Response) return caller;
  if (caller.kind !== 'viewer') return wrongCaller('Interactions come from the desktop that draws the overlay');
  const body = await readJson(request);
  if (body instanceof Response) return body;
  try {
    const o = overlayService().interact(caller.viewer, params['id'] ?? '', body);
    return jsonResponse({ id: o.id, interaction: o.lastInteraction });
  } catch (err) {
    return overlayErrorResponse({ request, locals }, err);
  }
};
