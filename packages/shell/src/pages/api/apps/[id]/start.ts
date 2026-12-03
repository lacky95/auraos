import type { APIRoute } from 'astro';
import { getAppManager } from '@aura/core';
import { buildInstanceDTO, jsonResponse, errorResponse } from '../../../../lib/appResponse.js';
import { bumpMru } from '../../../../lib/appMru.js';
import { requestUserId } from '../../../../lib/userContext.js';
import { notifyRefusal, startRefusal } from '../../../../lib/startRefusal.js';

/**
 * Start an app (or reuse its running single instance). A refusal answers the
 * structured error (lib/startRefusal.ts: 409 with the kernel's code, e.g.
 * `host-account-not-approved` with the fix, else 500 `start-failed`); with
 * `?notify=refusal` (a launch from the desktop) it also shows a toast with the
 * reason, so a click that starts nothing says why.
 */
export const POST: APIRoute = async ({ params, request, url }) => {
  const appId = params['id'];
  if (!appId) return errorResponse('Missing app id', 400);

  const mgr = getAppManager();
  if (!mgr.getManifest(appId)) return errorResponse(`App not found: ${appId}`, 404);

  try {
    // For the verified caller's user (D46): a new instance or a claimed pool member is theirs.
    const userId = (await requestUserId(request)) ?? undefined;
    const instanceId = await mgr.start(appId, userId ? { userId } : {});
    const dto = await buildInstanceDTO(instanceId);
    // Record AFTER start succeeds so a failed launch doesn't pollute the
    // dock with a missed app. Fire-and-forget — don't block the response
    // on the KV round-trip.
    void bumpMru(appId, userId);
    return jsonResponse({ instanceId, appId, ...dto });
  } catch (err) {
    const refusal = startRefusal({ id: appId, name: mgr.getManifest(appId)?.name }, err);
    if (url.searchParams.get('notify') === 'refusal') await notifyRefusal(refusal);
    return errorResponse(refusal.status, refusal.body);
  }
};
