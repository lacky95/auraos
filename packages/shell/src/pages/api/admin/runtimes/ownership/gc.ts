import type { APIRoute } from 'astro';
import { postGc } from '../../../../../lib/runtimeOwnership.ts';

/** D121: the runtime GC dry run (read-only); apply lands with 8.O (lib/runtimeOwnership.ts). */
export const POST: APIRoute = (ctx) => postGc(ctx);
