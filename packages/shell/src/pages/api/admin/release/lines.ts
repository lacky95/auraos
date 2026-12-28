import type { APIRoute } from 'astro';
import { liveReleaseDeps } from '../../../../lib/release/releaseAdmin.ts';
import { getLines } from '../../../../lib/release/releaseUpdate.ts';

/** `GET /api/admin/release/lines` [?stored=1]: the release lines (`aura update --list`); changes nothing. */
export const GET: APIRoute = async (ctx) => getLines(ctx, liveReleaseDeps(), { stored: ctx.url.searchParams.get('stored') === '1' });
