import type { APIRoute } from 'astro';
import { postUserIdMigrate } from '../../../../../lib/userIdMigrationAdmin.ts';

/** D116 M2: arm and run the reviewed user-id migration report (D124 system.user-id.migrate; lib/userIdMigrationAdmin.ts). */
export const POST: APIRoute = (ctx) => postUserIdMigrate(ctx);
