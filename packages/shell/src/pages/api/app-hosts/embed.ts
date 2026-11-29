import type { APIRoute } from 'astro';
import { liveAppViewDeps, requestAppEmbed } from '../../../lib/appView.ts';
import { json } from '../../../lib/approvals/service.ts';

/**
 * POST /api/app-hosts/embed — `apps.embed` (D104): a one-time handoff that
 * lets the calling app's PAGE show another app framed, for the user who has
 * it open, after the owner granted it and while the target opts in
 * (`composition.embed: "allow"`). App Host gateway only. lib/appView.ts.
 */
export const POST: APIRoute = async (ctx) => {
  try {
    return await requestAppEmbed(ctx.request, await liveAppViewDeps());
  } catch (err) {
    console.warn(`[app-hosts] embed handoff failed: ${(err as Error)?.name ?? 'error'}`);
    return json({ error: 'unavailable', message: 'AuraOS could not check this request; try again.' }, 503);
  }
};
