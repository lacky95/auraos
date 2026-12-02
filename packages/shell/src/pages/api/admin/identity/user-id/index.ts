import type { APIRoute } from 'astro';
import { getUserIdStatus } from '../../../../../lib/userIdMigrationAdmin.ts';

/** D116 M2: the read-only dry-run report of the user-id migration, the armed run and the journals (lib/userIdMigrationAdmin.ts). */
export const GET: APIRoute = (ctx) => getUserIdStatus(ctx);
