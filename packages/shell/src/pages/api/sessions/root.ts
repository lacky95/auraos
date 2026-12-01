import type { APIRoute } from 'astro';
import { postRootSession } from '../../../lib/rootSessions.ts';

/** D116 §2.3/§2.4/§3: a fresh owner approval for one root jump (lib/rootSessions.ts). */
export const POST: APIRoute = (ctx) => postRootSession(ctx);
