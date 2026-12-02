import type { APIRoute } from 'astro';
import { listSessions, liveSessionsDeps } from '../../../lib/sessionsApi.js';

/** D116 WP-S: your detachable sessions (`aura session ls`); the owner: `?all=1` lists every user's. */
export const GET: APIRoute = async ({ request }) => listSessions(request, await liveSessionsDeps());
