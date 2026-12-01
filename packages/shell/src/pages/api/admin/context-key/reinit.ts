import type { APIRoute } from 'astro';
import { reinitContextKey } from '../../../../lib/contextKey.ts';

/** The owner's fresh-approved Context re-initialization (D117.2, Q8): archives, never deletes (lib/contextKey.ts). */
export const POST: APIRoute = (ctx) => reinitContextKey(ctx);
