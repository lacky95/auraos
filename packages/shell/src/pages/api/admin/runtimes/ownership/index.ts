import type { APIRoute } from 'astro';
import { getOwnership } from '../../../../../lib/runtimeOwnership.ts';

/** D121: each runtime's ownership report, read-only (lib/runtimeOwnership.ts). */
export const GET: APIRoute = (ctx) => getOwnership(ctx);
