import type { APIRoute } from 'astro';
import { postUserIdRollback } from '../../../../../lib/userIdMigrationAdmin.ts';

/** D116 M2: the exact rollback of an unfinalized user-id migration (D124 system.user-id.rollback; lib/userIdMigrationAdmin.ts). */
export const POST: APIRoute = (ctx) => postUserIdRollback(ctx);
