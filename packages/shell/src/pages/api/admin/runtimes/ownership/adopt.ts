import type { APIRoute } from 'astro';
import { postAdopt } from '../../../../../lib/runtimeOwnership.ts';

/** D121: the adopt preview (read-only); apply lands with 8.O (lib/runtimeOwnership.ts). */
export const POST: APIRoute = (ctx) => postAdopt(ctx);
