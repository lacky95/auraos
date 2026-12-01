import type { APIRoute } from 'astro';
import { getContextKey } from '../../../../lib/contextKey.ts';

/** The Context master key's custody (D117.2): GET, never the key (lib/contextKey.ts). */
export const GET: APIRoute = (ctx) => getContextKey(ctx);
