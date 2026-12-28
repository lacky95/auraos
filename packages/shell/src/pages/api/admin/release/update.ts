import type { APIRoute } from 'astro';
import { liveReleaseDeps } from '../../../../lib/release/releaseAdmin.ts';
import { postUpdate } from '../../../../lib/release/releaseUpdate.ts';

/** `POST /api/admin/release/update` { line? }: `aura update`; one approval (version, commit, line), then build and switch. */
export const POST: APIRoute = async (ctx) => {
  let body: Record<string, unknown> = {};
  try { body = (await ctx.request.json()) as Record<string, unknown> ?? {}; } catch { /* empty body */ }
  return postUpdate(ctx, liveReleaseDeps(), body && typeof body === 'object' ? body : {});
};
