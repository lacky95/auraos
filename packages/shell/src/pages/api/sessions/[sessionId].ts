import type { APIRoute } from 'astro';
import { endSessionRoute, liveSessionsDeps } from '../../../lib/sessionsApi.js';

/** D116 WP-S: end one detachable session (`aura session end`): your own; the owner: anyone's. */
export const DELETE: APIRoute = async ({ request, params }) => endSessionRoute(request, String(params['sessionId'] ?? ''), await liveSessionsDeps());
