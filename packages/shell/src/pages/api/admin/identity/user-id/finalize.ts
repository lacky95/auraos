import type { APIRoute } from 'astro';
import { getUserIdFinalize, postUserIdFinalize } from '../../../../../lib/userIdMigrationAdmin.ts';

/** D116 M2: the finalization report and `aura admin user-id finalize` (D124 system.user-id.finalize; lib/userIdMigrationAdmin.ts). */
export const GET: APIRoute = (ctx) => getUserIdFinalize(ctx, ctx.url.searchParams.get('journal'));
export const POST: APIRoute = (ctx) => postUserIdFinalize(ctx);
