import type { APIRoute } from 'astro';
import { getMigrations, postMigrationAccept } from '../../../../../lib/runtimeOwnership.ts';

/** D121 O11: the D-4 switch journals (read-only) and the owner's explicit acceptance (lib/runtimeOwnership.ts). */
export const GET: APIRoute = (ctx) => getMigrations(ctx);
export const POST: APIRoute = (ctx) => postMigrationAccept(ctx);
